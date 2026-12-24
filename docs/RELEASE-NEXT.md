# 1.5.0 — en préparation

Journal des changements du cycle en cours, tenu au fil de l'eau. Il alimente les
notes de la release GitHub et les corrections du README, puis se vide une fois
la release publiée.

> **À tenir à jour au moment du commit, pas à la fin du cycle.** Pour la 1.4.3,
> six correctifs manquaient à l'appel : le journal avait été rempli pour les
> gros morceaux et oublié pendant les finitions. Ils n'ont été retrouvés qu'en
> relisant les 57 commits. Contre-vérification utile avant de publier : differ
> `src/locales/en.json` contre le tag précédent — toute chaîne d'interface
> ajoutée ou modifiée doit correspondre à une entrée écrite ici.
>
> **Les commits sans chaîne d'interface échappent à cette contre-vérification.**
> Pour la 1.4.12, le menu du clic droit passé aux icônes et groupes, et le
> correctif de la feuille du bas sur iOS, manquaient tous deux au journal : ni
> l'un ni l'autre n'avait touché `en.json`. Relire aussi `git log`.

## Fonctionnalités

- **Les résultats de recherche disent pourquoi ils sont là.** Le terme cherché
  est surligné dans le titre et le résumé ; quand il ne figure dans ni l'un ni
  l'autre — la recherche fouille le corps entier des articles, que la liste
  n'affiche pas — le résumé cède la place à l'extrait du corps qui a fait
  sortir l'article.

- **Mots-clés personnels dans la vue Intéressant.** Dans Réglages → Pondération
  du classement, le lecteur définit jusqu'à 20 mots-clés : les articles dont le
  titre en contient un (mot entier, insensible à la casse) passent en tête de
  la liste Intéressant, au-dessus du classement de la méthode choisie, avec un
  badge nommant le mot-clé. La préférence se synchronise au compte comme les
  poids personnalisés ; l'édition ne relance pas le classement, elle ne fait
  que réordonner.

- **La vue Intéressant voit plus loin que la dernière heure.** Le diagnostic du
  9 décembre : les 50 non lus les plus récents — tout ce qu'une page chargeait —
  dataient tous de moins de 2 h, et un flux bavard remplissait 63 des 100
  premiers ; le haut de la liste était « ce qui vient d'être publié », pas « ce
  qui vous intéresse ». Deux correctifs : la vue suit la chaîne de continuation
  jusqu'à 300 non lus (par lots de 50, peints au fil de l'eau, le classement se
  recalcule à chaque lot) ; et le pool classé plafonne à 10 articles les plus
  récents par flux — le surplus d'un flux bavard reste hors du classement,
  replié derrière un bouton « Plus de non-lus hors classement » en bas de la
  liste Intéressant (déplié, il reprend l'ordre de chargement). Les autres vues
  (Tous les flux, Non lus, le flux) gardent tous les articles : le plafond
  décide de ce qui est classé, pas de ce qui reste accessible.

- **« Booster ce flux » dans le menu contextuel de la barre latérale.** Les
  articles non lus du flux passent en tête de la liste Intéressant, sous les
  mots-clés personnels, quel que soit la méthode de classement choisie. Un
  petit repère ▲ marque le flux boosté dans la barre latérale ; la bascule ne
  relance pas le classement, elle réordonne. Le plafond de 10 articles par
  flux reste en vigueur : un flux boosté épingle ses plus récents articles non
  lus, le surplus reste hors du classement (replié en bas de la liste
  Intéressant) — le boost reste un pur réordonnage. La liste des flux boostés
  se gère dans Réglages → Pondération du classement, sous les mots-clés
  personnels (suppression seule : booster vit au menu contextuel, où le flux
  est sous la main).

## Corrections et améliorations

- **Le bas de la vue Intéressant n'empile plus le surplus d'un flux bavard.**
  Le plafond de 10 articles par flux ne réglait que le pool classé : les
  articles au-delà étaient ajoutés tels quels après lui, dans l'ordre de
  chargement. Comme WELT et FAZ publient le plus, ils remplissaient cette
  queue ; et comme elle est plus récente que les derniers articles classés,
  un second bandeau « Aujourd'hui » réapparaissait sous un jour plus ancien.
  Le surplus est désormais replié par défaut derrière un bouton en bas de la
  liste Intéressant (déplié, il reprend sa place et l'ordre de chargement) ;
  les autres vues n'ont pas changé et montrent toujours tous les articles.

- **La vue Intéressant ne bouge plus sous les yeux.** Trois causes au « ça se
  retrie tout seul » : l'ordre publié était rejoué tel quel au premier rendu,
  appliqué à un pool qui avait changé depuis ; chaque remontage repartait de
  zéro et devait re-télécharger preuves et scores avant de publier ; et à
  chaque frontière d'époque (retour dans l'onglet, retour depuis la lecture,
  bascule de vue) la liste se classait une première fois avec les signaux de
  l'époque précédente, puis une seconde fois à la publication. Les entrées de
  classement publiées (preuves, scores sémantiques, couverture, groupes
  d'articles) sont désormais enregistrées sur l'appareil : au démarrage comme
  au retour, le premier rendu classe le pool réel avec ces entrées — ni ordre
  rejoué, ni état vide. Le classement ne se relance plus qu'à la publication
  de l'époque, au changement de méthode ou de poids, et à l'arrivée d'un
  premier signal de contexte ; une frontière d'époque ne réordonne plus rien
  par elle-même. Les lignes de story restent groupées jusqu'à cette
  publication, au lieu de se dégrouper puis de se regrouper. Les groupes
  d'articles fraîchement récupérés à l'ouverture (nouvelle story publiée
  depuis la dernière visite) sont bien appliqués à la publication de
  l'époque : les entrées enregistrées au premier rendu ne bloquent plus le
  remplissage. Passé 12 h, les entrées enregistrées sont ignorées et la liste
  reclasse le pool avec ce que les acquisitions rapportent.

- **Le curseur « Publisher consensus » de la méthode Custom agit vraiment.**
  Les réponses de `/coverage` n'alimentaient qu'un compteur d'affichage :
  aucun créneau d'évidence `consensus` n'était construit, donc le poids
  consensus (40 par défaut) ne changeait jamais le classement pendant que
  chaque cohorte payait les embeddings. La couverture est désormais versée
  dans la carte d'évidence — grappe mesurée → boost mesuré, zéro origine →
  « rien trouvé », hors fenêtre 48 h → neutre.

- **La classification « Sites peu fréquents » est de nouveau persistée.**
  Depuis le renforcement de la définition (v4, octobre), les flux à historique
  trop mince (<2 articles sur 90 jours ou fenêtre <30 jours) étaient comptés
  comme erreurs de scan : la classification n'était jamais enregistrée, donc
  chaque visite repartait d'un scan complet de plusieurs minutes — interrompu
  par la moindre navigation — et la vue restait vide. Un historique trop mince
  est désormais classé « non éligible » (son résultat dans la vue est
  identique) et la classification est enregistrée ; le TTL de 24 h du cache
  serveur rouvre la question quand le flux publie à nouveau.

- **Le menu des méthodes de classement perd quatre expériences lexicales.**
  Le Bake-off du registre (3 000 articles les plus récents, découpage
  chronologique référence/évaluation, IC bootstrap 95 %) n'a trouvé aucune
  configuration où *Weighted terms + IDF*, *Synonyms + stemming*,
  *Topic / interest profiles* ou *Combined* battent la méthode par défaut,
  pendant qu'elles alourdissent chaque classement. Le menu passe de quinze à
  onze méthodes ; un choix enregistré qui porte une méthode supprimée retombe
  sur *Current*.

- **« Tout marquer comme lu » demande par une boîte de dialogue** (issue #17,
  signalée par @alasdair64) au lieu de changer le bouton en « Confirmer ? » :
  ce second état tombait sous le curseur, si bien qu'un double-clic le validait
  — et le bouton, voisin de « Non lus » et « Favoris », se lisait comme un
  filtre. La boîte annonce le nombre d'articles et la vue concernée. Le réglage
  « Confirmer avant de tout marquer comme lu » la gouverne toujours : désactivé,
  un clic agit immédiatement, comme avant.
- **On peut revenir en arrière après un « tout marquer comme lu »** : un bandeau
  « Annuler » rend non lus exactement les articles qui l'étaient — jusqu'à
  25 000, de quoi couvrir les comptes qui suivent beaucoup de flux. Au-delà, la
  boîte prévient d'avance que l'action sera définitive. Le bandeau final dit
  combien d'articles sont revenus, et le signale quand il en manque.
- **La confirmation avant « tout marquer comme lu » est active par défaut.**
  Les installations existantes gardent le réglage qu'elles avaient.
- **« Tout lu au-dessus / en dessous » demande dans la même boîte** que le
  bouton « Tout lu », au lieu de changer l'entrée du menu en « Confirmer ? ».
- **Les écritures longues se voient** : l'annulation affiche son avancement
  dans son propre bandeau — « Annulation… 300/1 200 » et une jauge — au lieu de
  disparaître dès le clic ; la barre du haut couvre le reste.

- **La barre d'état de la recherche reste affichée une fois le balayage
  terminé** et annonce le nombre de résultats — « lus compris » quand la vue
  filtre les non lus. Elle disparaissait : plus rien ne distinguait alors une
  liste de résultats d'une liste ordinaire, au point de faire croire que la
  recherche ne se lançait pas.
- **La loupe de la recherche envoie vraiment la recherche.** Elle n'était
  qu'une icône : la recherche ne partait qu'en validant au clavier, et sur les
  claviers logiciels où cette validation ne soumet pas le formulaire, elle
  restait inatteignable.
- **Extraction d'article : les images et les liens relatifs ne cassent plus**
  quand le navigateur extrait lui-même la page (le repli, quand la route
  serveur n'a pas pu répondre). La CSP refusait le `<base>` posé pour résoudre
  ces URLs, qui pointaient alors vers FriRSS au lieu du site d'origine — 404
  sur les images, liens qui ramenaient dans l'application.

## Sous le capot

_(rien pour l'instant)_

## Actions requises à la mise à jour

_(aucune)_

## Documentation

_(rien pour l'instant)_
