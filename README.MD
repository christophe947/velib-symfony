# 🚲 Velib Tracker

Application web de mobilité urbaine permettant de consulter la disponibilité des stations Vélib, de planifier ses déplacements et de naviguer à pied ou à vélo grâce à une carte interactive.

🌐 **Application accessible sur [velib-tracker.fr](https://velib-tracker.fr/)**

## ✨ Fonctionnalités

### 🗺️ Carte interactive

- Affichage des stations Vélib à Paris et dans les communes desservies
- Disponibilité actualisée des vélos et des places de stationnement
- Distinction entre vélos mécaniques et électriques
- Indicateurs visuels de disponibilité
- Regroupement des stations selon le niveau de zoom
- Navigation cartographique en 2D et 3D
- Actualisation dynamique des données sans rechargement de la page

### 🔎 Recherche et géolocalisation

- Recherche de stations, d'adresses, de communes et d'arrondissements
- Recherche tolérante aux fautes de frappe
- Proposition de stations proches d'une adresse
- Géolocalisation et recentrage sur la position de l'utilisateur
- Suivi GPS de la position
- Affichage détaillé des stations

### 🧭 Navigation GPS

- Calcul d'itinéraires à pied et à vélo
- Navigation vers une station sélectionnée
- Suivi de la progression sur l'itinéraire
- Orientation par boussole en mode piéton
- Orientation par cap GPS en mode vélo
- Interpolation des déplacements du marqueur et de la caméra
- Détection des sorties d'itinéraire
- Recalcul automatique du trajet
- Changement de destination pendant la navigation
- Maintien de l'écran actif sur les appareils compatibles

### 🔀 Planificateur multimodal

- Sélection d'un départ et d'une destination : position GPS, adresse ou station
- Comparaison entre trajet piéton et trajet combinant marche et Vélib
- Sélection automatique des stations de prise et de dépôt selon leur disponibilité
- Calcul d'itinéraires marche → Vélib → marche
- Prise en compte des utilisateurs déjà en déplacement sur un Vélib
- Aperçu cartographique des différentes étapes
- Navigation continue avec transitions entre les modes de déplacement
- Confirmation de la prise et du dépôt du vélo

### 📱 Expérience utilisateur

- Application cartographique accessible directement depuis la page d'accueil
- Interface responsive adaptée aux ordinateurs et smartphones
- Panneau mobile interactif de type bottom sheet
- Interactions tactiles adaptées à la navigation cartographique
- Gestion des erreurs réseau et GPS
- Conservation de l'état utilisateur lors de l'actualisation des stations

## 🛠️ Technologies utilisées

### Backend

- PHP
- Symfony
- Symfony Cache
- API Vélib — données GBFS
- Données géographiques GeoJSON

### Frontend

- JavaScript ES Modules
- MapLibre GL JS
- Bootstrap 5
- Cupertino Pane
- Fuse.js
- CSS responsive
- Symfony AssetMapper / ImportMap

### Cartographie et navigation

- OpenStreetMap
- Fonds cartographiques vectoriels
- Valhalla Routing Engine
- API Geolocation
- Device Orientation API
- Screen Wake Lock API

### Développement et infrastructure

- Git / GitHub
- Node.js — tests JavaScript
- Composer
- Apache
- WampServer — environnement local
- o2switch — hébergement

## 🏗️ Architecture du projet

Le frontend repose sur une architecture JavaScript modulaire, organisée par domaines fonctionnels.

```
assets/maplibre/
│
├── app.js
├── map.js
│
├── geography/
│   ├── geometry.js
│   └── zones.js
│
├── location/
│   ├── geolocation.js
│   └── userTracking.js
│
├── map/
│   ├── cameraController.js
│   ├── stations.js
│   └── layers/
│
├── navigation/
│   ├── navigation.js
│   ├── navigationSession.js
│   ├── routing.js
│   ├── routeFormatting.js
│   ├── routePlanner.js
│   ├── multimodalNavigationController.js
│   ├── stationPanel.js
│   ├── compass.js
│   ├── screenWakeLock.js
│   └── ui/
│
├── search/
│
└── shared/
```

*Arborescence simplifiée des principaux modules.*

Cette organisation permet de séparer progressivement :

- Les calculs métier
- La gestion des données géographiques
- L'acquisition des positions GPS
- Le calcul des itinéraires
- Le cycle de vie des sessions de navigation
- La présentation cartographique
- Les interactions utilisateur

### Principes de développement

Le projet privilégie une architecture maintenable, évolutive et pragmatique, fondée sur les principes suivants :

- **KISS** — privilégier les solutions simples
- **DRY** — éviter les duplications de logique
- **YAGNI** — ne pas introduire prématurément de fonctionnalités ou d'abstractions
- Séparation des responsabilités
- Refactoring progressif
- Tests automatisés et validation en conditions réelles

## ⚡ Performance et robustesse

Une attention particulière est portée à la réactivité de l'application, notamment sur mobile.

- Mise en cache serveur des données Vélib
- Utilisation de données de secours en cas d'indisponibilité temporaire de l'API
- Actualisation périodique des disponibilités
- Limitation des mises à jour cartographiques inutiles
- Réutilisation des fonctions communes de calcul d'itinéraire
- Séparation des calculs de progression et des animations graphiques
- Gestion des requêtes concurrentes et des réponses obsolètes
- Optimisation progressive des traitements GPS

## 🚀 Installation locale

### Prérequis

- PHP compatible avec la version de Symfony utilisée
- Composer
- Git
- Node.js pour les tests JavaScript
- Symfony CLI ou serveur web local

### Cloner le projet

```bash
git clone https://github.com/christophe947/velib-symfony.git
cd velib-symfony
```

### Installer les dépendances

```bash
composer install
```

### Configurer l'environnement

Créer un fichier `.env.local` pour les paramètres spécifiques à l'environnement local.

### Installer les dépendances frontend

```bash
php bin/console importmap:install
```

### Lancer le serveur Symfony

```bash
symfony server:start
```

## 🧪 Tests automatisés

Le projet dispose d'une suite de tests JavaScript couvrant notamment :

- Les calculs géométriques
- La recherche et la géolocalisation
- Le calcul et la sélection des itinéraires
- La progression GPS
- Le cycle de vie des sessions de navigation
- Les transitions multimodales
- Le comportement de la caméra
- La gestion des annulations et des requêtes concurrentes

Exécuter les tests :

```bash
node --test --test-concurrency=1 tests-js/*.test.mjs
```

Les tests automatisés sont complétés par des essais en conditions réelles, notamment sur Safari iPhone.

## 📦 Déploiement

Le projet est hébergé chez o2switch.

Après une mise à jour du code :

```bash
git pull origin develop

composer install --no-dev --optimize-autoloader

php bin/console asset-map:compile
php bin/console cache:clear --env=prod
```

## 🗺️ Roadmap

### 🚧 En cours

- Refactoring progressif de l'architecture JavaScript
- Simplification des processus métier
- Optimisation de la progression GPS
- Amélioration de la fluidité du marqueur et de la caméra
- Optimisation des calculs géométriques
- Renforcement de la fiabilité de la navigation multimodale
- Amélioration de la couverture des tests automatisés

### 🔜 Prochaines évolutions

- Amélioration de l'expérience Progressive Web App (PWA)
- Optimisation de la navigation en environnement urbain
- Amélioration du comportement en mode portrait et paysage
- Préférences de vélos mécaniques ou électriques dans le planificateur
- Stations favorites
- Informations détaillées sur les vélos lorsque les données sont disponibles
- Optimisation de l'accessibilité et du référencement

### 🔮 Évolutions possibles

- Historique des disponibilités
- Analyse historique du réseau
- Détection d'anomalies
- Indicateur de fiabilité des vélos
- Statistiques et prédictions de disponibilité
- Amélioration de la sélection des stations selon leur fiabilité

## 🎯 Vision du projet

Velib Tracker a pour ambition de proposer un véritable assistant de mobilité urbaine autour du réseau Vélib.

L'objectif est d'accompagner l'utilisateur tout au long de son déplacement, depuis la recherche d'un vélo jusqu'à son arrivée à destination, en combinant intelligemment la marche, le vélo et les disponibilités du réseau.

Le développement privilégie une expérience utilisateur simple, rapide et fluide, soutenue par une architecture logicielle robuste et évolutive.

---

🚲 **Velib Tracker — Simplifier les déplacements à Vélib.**