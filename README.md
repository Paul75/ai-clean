# ai-clean — Nettoyeur de signatures d'IA dans un dépôt de code

`ai-clean.mjs` est un script Node.js **sans aucune dépendance** (stdlib uniquement,
Node >= 18) qui balaie un répertoire et supprime :

1. **Les lignes d'attribution IA** dans tous les fichiers texte :
   `// Generated with Claude Code`, `# Co-Authored-By: Claude <noreply@anthropic.com>`,
   `<!-- Created by Gemini -->`, « Généré avec ChatGPT », `/* Written by Copilot */`,
   footer `claude.com/claude-code`, `<meta name="generator" content="...">`, etc.
   Vendeurs couverts : Claude/Anthropic, ChatGPT/OpenAI/GPT, GitHub Copilot,
   Gemini, Cursor, Windsurf/Codeium, DeepSeek, Grok, Qwen, Llama, Mistral,
   Perplexity + mentions génériques (« AI », « LLM »), en anglais et en français.
   Les bannières légitimes des générateurs de code (`protoc`, `DO NOT EDIT`,
   `openapi-generator`, Prisma, etc.) sont **protégées** : elles ne sont touchées
   que si un vendeur IA est explicitement nommé.

2. **Les caractères invisibles** parasites ou dangereux :
   - partout : zero-width (ZWSP/ZWNJ/ZWJ), bidi (attaques « Trojan Source »,
     CVE-2021-42574), tag chars, caractères de format dépréciés, BOM,
     soft hyphen, contrôles ;
   - dans les fichiers de **code** : espaces Unicode exotiques (insécable U+00A0,
     insécable fine U+202F…) normalisés en espace simple ;
   - dans la **prose** (.md, .txt…) : l'espace insécable français est conservé,
     c'est de la typographie légitime.

**Les sélecteurs de variation (U+FE0F/U+FE0E) sont conservés par défaut** :
ce sont les caractères qui font rendre les émojis correctement
(`⚠` + VS16 = `⚠️`, idem `✔️`, `ℹ️`…), très présents dans les chaînes UI,
messages de log et scripts. Ils sont comptés (ligne « Info » du terminal,
section dédiée du rapport) mais jamais modifiés sans l'option `--strip-vs`.

Nuance importante : dans les chaînes UI d'une application francophone, l'espace
insécable avant `: ; ! ?` est souvent **voulu** (typographie française). Si le
« Détail » du scan montre surtout des « espace insécable » dans tes sources,
passe l'option `--keep-nbsp` : les insécables seront préservés partout, seuls
les zero-width, bidi et autres caractères dangereux seront retirés.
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

# 2. Nettoyage des fichiers (copies .bak créées)
node ai-clean.mjs /chemin/vers/mon-repo --apply

# 3. Fichiers + historique Git (trailers des commits)
node ai-clean.mjs /chemin/vers/mon-repo --git --apply
```

Le **dry-run est le mode par défaut** : rien n'est écrit sans `--apply`,
et un rapport `ai-clean-report.md` (chemin modifiable via `--report=`)
liste chaque ligne supprimée et chaque caractère traité.

Sur les grands dépôts, une **barre de progression** s'affiche pendant l'analyse :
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
| `--no-backup` | ne pas créer de copies `.bak` en mode `--apply` |
| `--no-invisible` | ignorer les caractères invisibles |
| `--no-watermarks` | ignorer les lignes d'attribution IA |
| `--no-report` | ne pas écrire le rapport Markdown |
| `--report=<chemin>` | chemin du rapport (défaut : `ai-clean-report.md`) |
| `--exclude=a,b,c` | dossiers exclus en plus des exclusions standard |
| `--ext=py,js` | limiter le scan à certaines extensions |
| `--keep-nbsp` | préserver les espaces insécables même dans le code |
| `--strip-vs` | retirer aussi les sélecteurs de variation (VS16 des émojis) |
| `--quiet` | sortie terminale minimale |
| `--no-progress` | pas de barre de progression (auto : terminal interactif uniquement) |
| `--help`, `--version` | aide / version |

## Exclusions

Ignorés d'office : `.git`, `node_modules`, `dist`, `build`, `out`, `target`,
`venv`, `__pycache__`, `coverage`, `.next`, `.nuxt`, `.angular`, `.vite`,
`.svelte-kit`, `.parcel-cache`, `.expo`, `.dart_tool`, `.idea`, `vendor`, etc.
— plus tout ce que ton `.gitignore` liste (racine et .gitignore imbriqués ;
support simplifié des motifs `*`, `**`, `?`, `!négation`). Les caches de build
(`.angular/cache`, bundles Vite…) contiennent du code tiers minifié qu'il ne
faut pas modifier : ils sont exclus par défaut. Les fichiers binaires et
non-UTF8 sont détectés et sautés. Les liens symboliques ne sont pas suivis.

## Mode `--git` (historique)

Claude Code ajoute par défaut aux messages de commit :

```
Generated with [Claude Code](https://claude.com/claude-code)

Co-Authored-By: Claude <noreply@anthropic.com>
```

En dry-run, `--git` liste les commits concernés. Avec `--git --apply`, le
script réécrit les messages via **git filter-repo** (installé automatiquement
à côté du callback `.ai-clean-commit-callback.py`, sinon installe-le :
`pip3 install git-filter-repo`).

Avertissements importants :
- réécrire l'historique **change tous les hashes** : il faudra un
  `git push --force-with-lease` et prévenir les collaborateurs ;
- crée une branche de secours avant : `git branch backup-avant-nettoyage` ;
- le working tree doit être propre (commit/stash avant), sinon le script
  s'arrête ;
- les co-auteurs humains (`Co-Authored-By: Alice`) sont préservés.

## Prévention (mieux vaut ne pas générer l'attribution)

Chez toi, dans `~/.claude/settings.json` ou par projet dans
`<repo>/.claude/settings.json` :

```json
{
  "includeCoAuthoredBy": false
}
```

Claude Code cessera d'ajouter le trailer à chaque commit. Une consigne dans
`CLAUDE.md` (« ne jamais ajouter de mention Generated with / Co-Authored-By »)
complète le réglage.

## Limites connues

- Le support `.gitignore` est simplifié (motifs complexes rares mal gérés).
- Un bloc de commentaire orphelin (`/* */`) peut rester si seule sa ligne
  centrale était une signature.
- Les numéros de ligne des caractères invisibles sont donnés après suppression
  des lignes d'attribution (remarque présente dans le rapport).
- Les détecteurs de motifs sont des heuristiques : relis toujours le dry-run
  avant `--apply`.

## Fichiers

- `ai-clean.mjs` — le script (unique, sans dépendance)
- `exemple-rapport.md` — rapport réel produit sur un cas de test
