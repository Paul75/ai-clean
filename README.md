# ai-clean — Nettoyeur de signatures d'IA dans un dépôt de code

`ai-clean.mjs` (v1.4.0) est un script Node.js **sans aucune dépendance**
(stdlib uniquement, Node >= 18) qui balaie un répertoire et supprime :

1. **Les lignes d'attribution IA** dans les fichiers texte :
   `// Generated with Claude Code`, `# Co-Authored-By: Claude <noreply@anthropic.com>`,
   `Claude-Session: https://claude.ai/code/session_…`,
   `<!-- Created by Gemini -->`, « Généré avec ChatGPT », `/* Written by Copilot */`,
   footer `claude.com/claude-code`, `<meta name="generator" content="...">`, etc.
   Vendeurs couverts : Claude/Anthropic, ChatGPT/OpenAI/GPT, GitHub Copilot,
   Gemini, Windsurf/Codeium, DeepSeek, Qwen, Llama, Mistral, Perplexity, plus
   les noms propres `Cursor`, `Grok`, `LLM`, `AI`, `IA`, en anglais et en français.
   Les bannières légitimes des générateurs de code (`protoc`, `DO NOT EDIT`,
   `openapi-generator`, Prisma, etc.) sont **protégées** : elles ne sont touchées
   que si un vendeur IA strict est explicitement nommé.

   Règles de détection (v1.4) :
   - une signature suit le schéma **action + connecteur + vendeur**
     (« Generated **with** Claude », « Écrit **grâce à** Copilot »), ou l'ordre
     inverse **en début de ligne** (« Claude a refactoré ce module ») ;
   - les mots ambigus (`cursor`, `grok`, `llm`, « ai ») ne comptent que sous
     leur forme de nom propre : `cursor.execute(… created_at …)`,
     `{"model": "gpt-4", "created": …}`, « j'ai corrigé » ou « AI-powered »
     ne sont **jamais** touchés ;
   - dans les fichiers de **code**, seules les lignes de **commentaire** et
     les vrais pieds de page (« Generated with… ») sont supprimés, jamais
     une instruction ; dans la prose (`.md`, `.txt`…), toute ligne reconnue
     peut l'être ;
   - le lien `claude.com/claude-code` n'est supprimé que dans un contexte de
     pied de page (« Generated with… », 🤖), pas dans une phrase de doc.

2. **Les caractères invisibles** parasites ou dangereux :
   - **toujours supprimés** : zero-width space (ZWSP), word joiner, bidi
     override/embedding/isolate (attaques « Trojan Source », CVE-2021-42574),
     tag chars, caractères de format dépréciés, BOM au milieu d'un fichier,
     annotations interlinéaires, caractères de contrôle (sauf `ESC` et saut
     de page, conservés) ;
   - **ZWJ / ZWNJ** : supprimés seulement entre deux caractères ASCII (cas
     d'injection) ; conservés au contact de caractères non ASCII (emojis
     composés 👨‍👩‍👧, persan, langues indiques) ;
   - **drapeaux emoji à tag chars** (🏴 + tags, ex. Angleterre) : préservés ;
   - **LRM, RLM, trait d'union conditionnel (U+00AD)** : supprimés dans le
     code, conservés dans la prose (césure, hébreu, arabe) ;
   - **BOM de début de fichier** : préservé (`--strip-bom` pour le retirer) ;
   - **espaces Unicode exotiques** (insécable U+00A0, fine U+202F…) dans le
     code : traitement « smart », voir ci-dessous.

**Les sélecteurs de variation (U+FE0F/U+FE0E) sont conservés par défaut** :
ce sont les caractères qui font rendre les émojis correctement
(`⚠` + VS16 = `⚠️`, idem `✔️`, `ℹ️`…), très présents dans les chaînes UI,
messages de log et scripts. Ils sont comptés (ligne « Info » du terminal,
section dédiée du rapport) mais jamais modifiés sans `--strip-vs`.

### Espaces insécables : mode « smart » (défaut)

Dans une application francophone, l'insécable avant `: ; ! ?` est souvent
**voulu**. Depuis la v1.4, aucune option n'est nécessaire pour le préserver :

- dans les langages analysés (JS/TS, Java, Go, Rust, C/C++, C#, PHP, Python,
  shell, SQL, CSS, JSON…), les insécables situés **dans une chaîne ou un
  commentaire** sont conservés (les blocs `/* */` et les docstrings Python
  sont suivis d'une ligne à l'autre) ;
- ceux situés **dans le code** (`const\u00A0x = 1`) sont remplacés par un
  espace simple, ainsi que ceux de l'**indentation**, de la **fin de ligne**
  ou **collés à un autre espace** (partout dans les fichiers de code) ;
- dans le balisage et les données (HTML, Vue, XML, YAML, TOML, MD…), seuls
  ces espaces « parasites » sont corrigés ;
- dans la prose (fichiers non code), rien n'est touché.

Les insécables conservés sont comptés (« conservé ») dans le terminal et le
rapport. `--fix-nbsp` remplace *tous* les espaces exotiques du code (comportement
v1.3) ; `--keep-nbsp` n'y touche jamais.

Ne nettoie jamais à la main des bundles tiers minifiés (KaTeX contient par
exemple des opérateurs invisibles intentionnels) — ils sont dans des caches
exclus par défaut (`.angular`, `.vite`, `.svelte-kit`…).

Ce que l'outil ne fait **pas** (volontairement) :
- il ne réécrit pas le texte pour « effacer une signature statistique » :
  les LLM n'insèrent aucun filigrane caché à base de caractères invisibles,
  et les filigranes statistiques (ex. SynthID-Text de Google) ne se retirent
  ni par suppression de caractères ni par paraphrase ;
- il ne modifie que du code dont tu as les droits, en vue d'un dépôt propre,
  pas de masquer l'usage de l'IA là où une déclaration est exigée.

## Utilisation

```bash
# 1. Aperçu (aucune écriture)
node ai-clean.mjs /chemin/vers/mon-repo

# 2. Nettoyage des fichiers (sauvegardes dans .ai-clean-backup/)
node ai-clean.mjs /chemin/vers/mon-repo --apply

# 3. Historique Git d'abord, puis fichiers
node ai-clean.mjs /chemin/vers/mon-repo --git --apply

# 4. En CI : échoue (code 2) si une signature ou un invisible est détecté
node ai-clean.mjs . --check --quiet --no-report
```

Le **dry-run est le mode par défaut** : rien n'est écrit sans `--apply`,
et un rapport `ai-clean-report.md` (chemin modifiable via `--report=`)
liste chaque ligne supprimée et chaque caractère traité. **Relis-le avant
`--apply`** : les détecteurs sont des heuristiques.

### Sauvegardes

En `--apply`, chaque fichier modifié est copié dans
`.ai-clean-backup/<horodatage>/<chemin relatif>` avant écriture. Ce dossier
contient son propre `.gitignore` (`*`) : un `git add .` ne l'embarque pas, et
le scan l'ignore. Les écritures sont **atomiques** (fichier temporaire puis
renommage) et conservent les permissions, les fins de ligne (LF/CRLF) et le
BOM. `--no-backup` désactive les sauvegardes.

### Barre de progression

Sur les grands dépôts, une barre de progression s'affiche pendant l'analyse :
fichiers traités / total avec pourcentage, fichier en cours, signatures déjà
détectées, temps écoulé et estimation restante. Elle est écrite sur **stderr**
pour ne pas polluer stdout ; elle s'active automatiquement quand le terminal
est interactif et se coupe en sortie redirigée (pipe, CI) ainsi qu'avec
`--quiet` ou `--no-progress`. `AI_CLEAN_PROGRESS=1` la force, pratique pour
`env AI_CLEAN_PROGRESS=1 node ai-clean.mjs … | tee log.txt`.

## Options

| Option | Effet |
|---|---|
| `--apply` | écrit les modifications (défaut : dry-run) |
| `--git` | traite aussi l'historique Git (messages de commits) |
| `--no-backup` | pas de sauvegarde des fichiers modifiés |
| `--no-git-backup` | pas de clone miroir avant réécriture de l'historique (déconseillé) |
| `--no-invisible` | ignorer les caractères invisibles |
| `--no-watermarks` | ignorer les lignes d'attribution IA |
| `--no-report` | ne pas écrire le rapport Markdown |
| `--report=<chemin>` | chemin du rapport (défaut : `ai-clean-report.md`) |
| `--exclude=a,b,c` | dossiers exclus en plus des exclusions standard |
| `--ext=py,js` | limiter le scan à certaines extensions |
| `--keep-nbsp` | ne jamais toucher aux espaces insécables / exotiques |
| `--fix-nbsp` | remplacer *tous* les espaces exotiques du code (comportement v1.3) |
| `--strip-vs` | retirer aussi les sélecteurs de variation (code) |
| `--strip-bom` | retirer aussi le BOM de début de fichier |
| `--strict` | tout nettoyer, comme en v1.3 : ZWJ/ZWNJ, LRM/RLM, U+00AD, VS, espaces exotiques |
| `--check` | code de sortie 2 si quelque chose est détecté (CI) |
| `--quiet` | sortie terminale minimale |
| `--no-progress` | pas de barre de progression (auto : terminal interactif uniquement) |
| `--help`, `--version` | aide / version |

## Exclusions

Ignorés d'office : `.git`, `node_modules`, `dist`, `build`, `out`, `output`,
`target`, `obj`, `venv`, `.venv`, `__pycache__`, `coverage`, `.next`, `.nuxt`,
`.angular`, `.vite`, `.svelte-kit`, `.parcel-cache`, `.expo`, `.dart_tool`,
`.idea`, `vendor`, `.ai-clean-backup`, etc. — plus tout dossier contenant un
`pyvenv.cfg` (environnement virtuel Python, quel que soit son nom) et tout ce
que ton `.gitignore` liste (racine et `.gitignore` imbriqués ; motifs `*`, `**`,
`?`, classes `[abc]`, échappements `\`, `!négation`). `bin/` et `env/` ne sont
**plus** exclus d'office (`bin/` contient souvent des sources).

Les caches de build (`.angular/cache`, bundles Vite…) contiennent du code tiers
minifié qu'il ne faut pas modifier : ils sont exclus par défaut. Les fichiers
binaires, non-UTF8 ou de plus de 8 Mo sont détectés et sautés. Les liens
symboliques ne sont pas suivis.

## Mode `--git` (historique)

Claude Code ajoute par défaut aux messages de commit :

```
🤖 Generated with [Claude Code](https://claude.com/claude-code)

Co-Authored-By: Claude <noreply@anthropic.com>
```

(et, selon la version, un trailer `Claude-Session: https://claude.ai/code/session_…`).

En dry-run, `--git` liste les commits concernés. Avec `--git --apply`, le
script réécrit les messages via **git filter-repo**, à installer au préalable
(`pip3 install git-filter-repo`). S'il est absent, le script s'arrête sans
rien modifier et écrit `.ai-clean-commit-callback.py` pour un lancement manuel.

Déroulé (l'historique est traité **avant** les fichiers) :

1. vérifications : dépôt Git, aucune modification non commitée sur les
   fichiers suivis (les fichiers non suivis ne gênent pas), `git filter-repo`
   disponible — au moindre échec, rien n'est modifié ;
2. **sauvegarde** : clone miroir à côté du dépôt
   (`<dépôt>-backup-ai-clean-<horodatage>.git`) ;
3. réécriture des messages : seules les lignes contenant un **vendeur IA**
   sont retirées (`Co-Authored-By: Claude`, `Generated with … Claude`,
   `Claude-Session:`, « Généré avec … ») ; « Auto-generated with protoc »
   ou « Regenerated with protoc 3.2 » restent intacts ;
4. restauration des remotes (`filter-repo` supprime `origin`) ;
5. nettoyage des fichiers, comme sans `--git`.

Avertissements importants :
- réécrire l'historique **change tous les hashes** : prévenir les
  collaborateurs, puis publier avec (commandes affichées par le script) :
  ```bash
  git fetch origin
  git push --force-with-lease --all origin
  git push --force-with-lease --tags origin
  ```
- **une branche de secours ne protège pas** : `filter-repo` réécrit toutes
  les refs, branche de secours comprise. Seul le clone miroir (automatique,
  sauf `--no-git-backup`) permet de revenir en arrière ;
- les co-auteurs humains (`Co-Authored-By: Alice`) sont préservés.

## Prévention (mieux vaut ne pas générer l'attribution)

Chez toi, dans `~/.claude/settings.json` ou par projet dans
`<repo>/.claude/settings.json` :

```json
{
  "attribution": {
    "commit": "",
    "pr": "",
    "sessionUrl": false
  }
}
```

Claude Code cessera d'ajouter le trailer et le pied de page. L'ancien réglage
`includeCoAuthoredBy` est **déprécié** (remplacé par `attribution` depuis la
v2.0.62). Une consigne dans `CLAUDE.md` (« ne jamais ajouter de mention
Generated with / Co-Authored-By ») complète le réglage.

## Limites connues

- La détection reste heuristique. Un commentaire légitime comme
  « // Created using the OpenAI client » est supprimé : relis toujours le
  dry-run avant `--apply`.
- Le suivi des chaînes et commentaires (mode « smart » des insécables) se fait
  ligne par ligne, avec propagation des blocs `/* */` et des docstrings
  Python. Une regex littérale contenant une quote peut le fausser sur la
  ligne concernée.
- Le support `.gitignore` reste simplifié (motifs très complexes rares mal gérés).
- Un bloc de commentaire orphelin (`/* */`) peut rester si seule sa ligne
  centrale était une signature.
- Les numéros de ligne des caractères invisibles sont donnés après suppression
  des lignes d'attribution (remarque présente dans le rapport).

## Changements v1.4.0

- Détection d'attribution resserrée (connecteur exigé, noms ambigus en nom
  propre seulement, frontières de mots Unicode, code : commentaires uniquement).
- Invisibles : ZWJ/ZWNJ, LRM/RLM, U+00AD, drapeaux emoji et BOM de début
  préservés quand c'est légitime ; `ESC` et saut de page conservés.
- Insécables : mode « smart » par défaut ; `--fix-nbsp` et `--strict` pour
  l'ancien comportement.
- Git : vérifications avant toute écriture, clone miroir automatique, remotes
  restaurés, callback limité aux signatures IA, trailer `Claude-Session` couvert.
- Écritures atomiques ; sauvegardes dans `.ai-clean-backup/` (auto-ignoré)
  au lieu de fichiers `.bak` voisins.
- Parser `.gitignore` : classes `[abc]`, `**`, échappements.
- `bin/` et `env/` ne sont plus exclus d'office ; détection des venv Python.
- Nouvelles options : `--strict`, `--fix-nbsp`, `--strip-bom`,
  `--no-git-backup`, `--check`.

## Fichiers

- `ai-clean.mjs` — le script (unique, sans dépendance)
- `exemple-rapport.md` — rapport réel produit sur un cas de test
