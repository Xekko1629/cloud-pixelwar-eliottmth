# Grafana (OBS-06)

Un seul Grafana, en **prd**, sur Cloud Run. Il lit Cloud Monitoring et Managed Service for
Prometheus des deux projets : l'application tourne en dev, le cluster des runners en prd.
Il ne dépend pas du cluster et garde son propre state (`grafana`).

## Accès

```mermaid
flowchart LR
    U["Membre de l'équipe"] -->|HTTPS| I["Identity-Aware Proxy<br/>compte Google autorisé"]
    I -->|run.invoker| G["Cloud Run grafana<br/>lecture seule, sans mot de passe"]
    G -->|monitoring.viewer| M["Cloud Monitoring prd et dev"]
```

- IAP est le seul chemin : aucun `allUsers` (SEC-01), l'agent IAP est le seul invoker.
- Les personnes autorisées sont dans `grafana_viewers` (`infra/access/prd.tfvars`), avec un rôle sur
  ce seul service.
- Derrière IAP, tout le monde est `Viewer` anonyme : pas de compte admin, pas de formulaire.
- Désactiver IAP ferme Grafana (403) ; cela ne l'ouvre pas.

URL : sortie `grafana_url`, `https://grafana-<numéro du projet>.europe-west1.run.app/d/pixelwar`.

## Configuration

L'image officielle est épinglée par digest. La source de données, le fournisseur de dashboards et
`dashboards/pixelwar.json` sont passés par variables d'environnement (32 Kio au plus chacune) et
écrits au démarrage : une modification crée une révision. Grafana ne stocke rien.

Pour changer un panneau : modifier le JSON, PR, tag. L'interface ne peut rien enregistrer.

## Coût

Aucune instance au repos, une au plus. Grafana Live est désactivé : il garderait un WebSocket par
onglet, facturé tant qu'il est ouvert. Les alertes restent dans Cloud Monitoring : rien ne tourne
entre deux requêtes. Le premier accès paie un démarrage à froid.

## Première mise en service

1. `scripts/apply-manual.sh prd iam` : API IAP et agent IAP.
2. Client OAuth d'IAP, **seul geste fait à la main**, une fois. Google a fermé l'API qui le créait
   (19 mars 2026) et le client géré par Google n'accepte que les comptes de l'organisation du projet,
   dont les Gmail de l'équipe ne font pas partie.
   1. [Branding](https://console.cloud.google.com/auth/branding?project=cloud-pixelwar-prod) : nom et
      e-mail d'assistance, audience **External**. Tant que l'application est « Testing », ajouter
      chaque membre dans **Audience → Test users**.
   2. [Clients](https://console.cloud.google.com/auth/clients?project=cloud-pixelwar-prod) : créer un
      client **Web application**, puis lui ajouter l'URI de redirection
      `https://iap.googleapis.com/v1/oauth/clientIds/<CLIENT_ID>:handleRedirect`.
   3. Donner le client à IAP. Coller le bloc entier : il demande l'ID, puis le secret sans l'afficher.

      ```sh
      (
        umask 077; F=$(mktemp); trap 'rm -f "$F"' EXIT
        printf 'Client ID : '; read -r CID
        printf 'Client secret : '; read -rs CS; echo
        printf 'access_settings:\n  oauth_settings:\n    client_id: %s\n    client_secret: %s\n' "$CID" "$CS" > "$F"
        gcloud iap settings set "$F" --project=cloud-pixelwar-prod
      )
      ```

   Pas de `google_iap_settings` : le secret du client entrerait dans le state Terraform.
3. Livrer un tag : `apply-grafana-prd` crée le service. Personne n'y entre encore.
4. `scripts/apply-manual.sh prd access` : ouvre Grafana à `grafana_viewers`, sur ce service seulement.

## Panneau vide

Le plugin Cloud Monitoring 12.6.7 (embarqué dans Grafana 13.3.2) renvoie un résultat **vide, sans
erreur**, quand une requête PromQL échoue. Tester la même requête dans **Metrics Explorer → PromQL**
du projet concerné : elle y affiche son erreur. Ce plugin plante aussi sur une requête qui ne
contient que `promQLQuery` : garder `timeSeriesList` (vérifié par les tests).

## Vérification

```sh
terraform -chdir=infra/grafana init -backend=false && terraform -chdir=infra/grafana test
scripts/check-no-public.sh cloud-pixelwar-prod   # grafana ne doit avoir aucun binding public
```

Ouvrir l'URL avec un compte autorisé, puis avec un compte qui ne l'est pas : le second est refusé.
