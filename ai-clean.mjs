#!/usr/bin/env node
/**
 * ai-clean.mjs v1.4.0 — Nettoyeur de signatures d'IA dans un dépôt de code.
 *
 * Supprime :
 *   1. les lignes d'attribution IA dans les fichiers sources
 *      (« Generated with Claude Code », « Co-Authored-By: Claude »,
 *       « Généré avec ChatGPT », « Written by Copilot », etc.) ;
 *   2. les caractères invisibles parasites ou dangereux (zero-width, bidi,
 *      tag chars, BOM parasite, insécables parasites — cf. « Trojan Source »).
 *
 * Usage :
 *   node ai-clean.mjs [répertoire] [options]
 *
 * Options :
 *   --apply              écrit réellement les modifications (défaut : dry-run)
 *   --git                traite aussi l'historique Git (trailers de commits)
 *   --no-backup          pas de sauvegarde des fichiers modifiés
 *   --no-git-backup      pas de clone miroir avant réécriture de l'historique
 *   --no-invisible       ne pas toucher aux caractères invisibles
 *   --no-watermarks      ne pas toucher aux lignes d'attribution IA
 *   --no-report          ne pas écrire le rapport Markdown
 *   --report=<chemin>    chemin du rapport (défaut : ai-clean-report.md)
 *   --exclude=a,b,c      dossiers exclus en plus des exclusions standard
 *   --ext=py,js          limiter le scan à certaines extensions
 *   --keep-nbsp          ne jamais toucher aux espaces insécables / exotiques
 *   --fix-nbsp           remplacer TOUS les espaces exotiques dans le code (v1.3)
 *   --strip-vs           retirer aussi les sélecteurs de variation (code)
 *   --strip-bom          retirer aussi le BOM de début de fichier
 *   --strict             comportement le plus agressif (équivalent v1.3)
 *   --check              code de sortie 2 si quelque chose est détecté (CI)
 *   --quiet              sortie terminale minimale
 *   --no-progress        pas de barre de progression (auto si terminal interactif)
 *   --version, --help
 *
 * Dry-run par défaut : aucune écriture sans --apply. Relis toujours le rapport :
 * une détection par motifs n'est jamais infaillible.
 *
 * Changements v1.4.0 (par rapport à v1.3.0) :
 *   - Détection d'attribution resserrée : un connecteur (with/by/avec/par…) est
 *     exigé, les mots ambigus (cursor, grok, llm, « ai ») ne comptent plus qu'en
 *     forme de nom propre (Cursor, Grok, LLM, AI, IA), « j'ai » n'est plus un
 *     vendeur, « created_at » n'est plus l'action « created ». Dans les fichiers
 *     de code, seules les lignes de commentaire / pieds de page sont supprimées.
 *   - Frontières de mots Unicode (accents) : « généré », « grâce à » fonctionnent.
 *   - Caractères invisibles : ZWJ/ZWNJ conservés s'ils sont utiles (emojis,
 *     persan, indien), LRM/RLM/U+00AD conservés dans la prose, drapeaux emoji à
 *     tag chars préservés, BOM de début préservé, ESC et FF conservés.
 *   - Espaces insécables : mode « smart » par défaut (ne touche ni les chaînes
 *     ni les commentaires ; corrige indentation, fin de ligne, doublons).
 *   - Git : vérifications AVANT toute écriture, clone miroir de sauvegarde, remote
 *     restauré après filter-repo, callback limité aux signatures IA.
 *   - Écritures atomiques, sauvegardes dans .ai-clean-backup/ (auto-ignoré).
 *   - Parser .gitignore : classes [abc], **, échappements.
 *
 * Prévention (Claude Code), dans ~/.claude/settings.json ou <projet>/.claude/settings.json :
 *   { "attribution": { "commit": "", "pr": "", "sessionUrl": false } }
 *   (includeCoAuthoredBy est déprécié.)
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF_PATH = fileURLToPath(import.meta.url);
const VERSION = '1.4.0';
const REPORT_NAME = 'ai-clean-report.md';
const GIT_CALLBACK_BASENAME = '.ai-clean-commit-callback.py';
const BACKUP_DIRNAME = '.ai-clean-backup';
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* Motifs de signatures IA                                             */
/* ------------------------------------------------------------------ */

// Frontières de mots Unicode (le \b de JS est ASCII, même avec le flag u).
const B_L = '(?<![\\p{L}\\p{N}_])';
const B_R = '(?![\\p{L}\\p{N}_])';

// Vendeurs IA explicites (insensibles à la casse).
const STRICT = [
  'claude(?:[\\s\\-]*code)?', 'anthropic', 'chatgpt', 'openai', 'gpt-?\\d[\\w.]*', 'gpt',
  'github\\s+copilot', 'copilot', 'gemini', 'windsurf', 'codeium', 'deepseek',
  'qwen[\\w.]*', 'llama[\\w.]*', 'mistral', 'perplexity',
].join('|');
// Noms ambigus : comptent seulement s'ils sont écrits exactement ainsi.
const PROPER = 'AI|IA|LLM|Cursor|Grok';
const PROPER_EXACT = /^(?:AI|IA|LLM|Cursor|Grok)$/;

const ACTIONS = [
  'co-?generated', 'co-?created', 'co-?written', 'co-?produced', 'co-?designed',
  'generated', 'created', 'written', 'wrote', 'produced', 'built', 'made', 'coded',
  'developed', 'implemented', 'refactored', 'reviewed', 'debugged', 'fixed', 'edited',
  'modified', 'designed', 'assisted', 'powered', 'maintained', 'helped', 'drafted',
  'translated', 'authored',
  'généré', 'créé', 'écrit', 'codé', 'développé', 'refactoré', 'refactorisé', 'corrigé',
  'assisté', 'réalisé', 'rédigé', 'traduit', 'conçu',
].join('|');

const CONNECT = 'with|by|using|via|avec|par|grâce\\s+à|thanks\\s+to';

const RE_STRICT = new RegExp(B_L + '(?:' + STRICT + ')(?![A-Za-z])', 'iu');
const RE_PROPER = new RegExp(B_L + '(?:' + PROPER + ')' + B_R, 'u'); // sensible à la casse

// « <action> ... <connecteur> ... <vendeur> » (ex. « Generated with Claude Code »).
const RE_PREFIX = new RegExp(
  B_L + '(?:' + ACTIONS + ')' + B_R + '.{0,120}?' + B_L + '(?:' + CONNECT + ')' + B_R,
  'iu'
);

// Ordre inverse, ancré en début de ligne (ex. « // Claude a refactoré ce module »).
const MARKER = '(?:\\/\\/+|\\/\\*+|\\*+|#+|<!--|--+|;+|%+|"""|\'\'\')';
const RE_COMMENT_LINE = new RegExp('^\\s*' + MARKER);
const INV_HEAD = '^\\s*(?:' + MARKER + '|[-+>])?\\s*';
const INV_TAIL = '(?:\\s+(?:a|ont|has|have|had|did|also|aussi|just|vient\\s+de))?\\s+(?:' + ACTIONS + ')' + B_R;
const RE_INV_STRICT = new RegExp(INV_HEAD + '(?:' + STRICT + ')(?![A-Za-z])' + INV_TAIL, 'iu');
const RE_INV_PROPER = new RegExp(INV_HEAD + '(' + PROPER + ')' + B_R + INV_TAIL, 'iu');

// Trailers de commit retrouvés dans des fichiers (.patch, notes, README…),
// éventuellement préfixés par un marqueur de commentaire.
const RE_COAUTH = new RegExp(
  String.raw`^\s*(?:\/\/+|#+|\*+|<!--|--+|;+|%+|\+|>)?\s*(?:(?:co-?authored-?by|assisted-?by)\s*[:\-\uFF1A]?\s*(?:claude|anthropic|chatgpt|openai|github copilot|copilot|gemini|cursor|windsurf|codeium|noreply@anthropic\.com)|claude-session\s*:\s*https?:\/\/claude\.ai\/code\/)`,
  'iu'
);
// Pieds de page type Claude Code (« Generated with ... », « Généré avec ... »).
const RE_FOOTER = /^\s*[^\p{L}\p{N}]{0,10}(?:generated with|généré avec|made with|écrit avec|built with|created with)/iu;
// Lien présent dans le footer officiel de Claude Code (+ contexte exigé).
const RE_LINK = /claude\.com\/claude-code|claude\.ai\/code/i;
const RE_LINK_CTX = /(?:generated|généré|made|created|built|written|écrit)(?![\p{L}\p{N}_]).{0,30}?(?:with|avec|by|par)|🤖/iu;
// Balise meta generator.
const RE_META = /<meta[^>]+name\s*=\s*["']generator["'][^>]*content\s*=\s*["'][^"']*(?:claude|chatgpt|openai|gemini|copilot|\bai\b)/i;
// Fichiers « auto-générés » légitimes : on ne touche pas à leur bannière
// (protoc, do not edit, codegen…) sauf si un vendeur IA strict est nommé.
const RE_GUARD = /\b(?:do\s*not\s*edit|protoc|protocol\s+buffer|grpc|thrift|antlr|bison|flatbuffers|swagger|openapi|xsd|protobuf|terraform|helm|bazel|cmake|meson|gettext|django|rails|laravel|graphql-codegen|openapi-generator|swagger-codegen|prisma|build_runner|json_serializable|freezed|twirp|connectrpc|wire|compiler|code\s*generator|auto-?generated)\b/i;

function isWatermarkLine(line, isCode = false) {
  const t = line.trimEnd();
  if (!t.trim()) return false;
  if (RE_COAUTH.test(t)) return true;
  if (RE_LINK.test(t) && RE_LINK_CTX.test(t)) return true;
  if (RE_META.test(t)) return true;

  const strict = RE_STRICT.test(t);
  const proper = RE_PROPER.test(t);
  if (!strict && !proper) return false;

  const footer = RE_FOOTER.test(t);
  // Dans le code, on ne supprime que des commentaires ou de vrais pieds de page :
  // jamais une instruction (cursor.execute(... created_at ...), {"created": …}).
  if (isCode && !footer && !RE_COMMENT_LINE.test(t)) return false;

  let hitStrict = false;
  let hitProper = false;

  const m = RE_PREFIX.exec(t);
  if (m) {
    const rest = t.slice(m.index + m[0].length, m.index + m[0].length + 100);
    if (RE_STRICT.test(rest)) hitStrict = true;
    else if (RE_PROPER.test(rest)) hitProper = true;
  }
  if (RE_INV_STRICT.test(t)) hitStrict = true;
  const mi = RE_INV_PROPER.exec(t);
  if (mi && PROPER_EXACT.test(mi[1])) hitProper = true;
  if (footer) {
    if (strict) hitStrict = true;
    else if (proper) hitProper = true;
  }

  if (hitStrict) return true;
  if (hitProper) return !RE_GUARD.test(t);
  return false;
}

/* ------------------------------------------------------------------ */
/* Caractères invisibles                                               */
/* ------------------------------------------------------------------ */

// Supprimés partout : ZWSP, word joiner & co, bidi override/embedding/isolate
// (Trojan Source), BOM parasite, annotations interlinéaires, tag chars,
// contrôles (hors \t \n \r, ESC \u001B et FF \u000C conservés).
// Un drapeau emoji à tag chars (🏴 + tags + cancel) est préservé.
const ALWAYS_CLASS = '[\\u180E\\u200B\\u2060-\\u2065\\u206A-\\u206F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF\\uFFF9-\\uFFFB\\u{E0000}-\\u{E007F}\\u0000-\\u0008\\u000B\\u000E-\\u001A\\u001C-\\u001F\\u007F]';
const RE_ALWAYS = new RegExp('(\\u{1F3F4}[\\u{E0020}-\\u{E007E}]+\\u{E007F})|' + ALWAYS_CLASS, 'gu');
// ZWJ/ZWNJ entre deux caractères ASCII (ou en bord de ligne) : jamais légitimes.
const RE_JOINER_ASCII = /(?<=^|[\t\r\x20-\x7E])[\u200C\u200D](?=$|[\t\r\x20-\x7E])/g;
const RE_JOINER_ANY = /[\u200C\u200D]/g;
// Trait d'union conditionnel, LRM, RLM : retirés dans le code, conservés dans la prose.
const RE_PROSE_SENS = /[\u00AD\u200E\u200F]/g;
// Sélecteurs de variation : conservés par défaut (rendu des émojis).
const RE_VS = /[\uFE00-\uFE0F]/g;
// Espaces Unicode exotiques.
const RE_EXOTIC = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;

function charLabel(ch) {
  const cp = ch.codePointAt(0);
  const named = {
    0x00AD: "trait d'union conditionnel",
    0x180E: 'séparateur mongol',
    0x200B: 'ZWSP (espace zéro)',
    0x200C: 'ZWNJ',
    0x200D: 'ZWJ',
    0x200E: 'LRM',
    0x200F: 'RLM',
    0x2060: 'word joiner',
    0x2065: 'non attribué',
    0xFEFF: 'BOM / ZWNBSP',
    0x00A0: 'espace insécable',
    0x2007: 'espace chiffre',
    0x2009: 'espace fine',
    0x202F: 'espace insécable fine',
    0x205F: 'espace moyenne math.',
    0x3000: 'espace idéographique',
  };
  if (named[cp]) return named[cp];
  if (cp >= 0x2000 && cp <= 0x200A) return 'espace Unicode U+' + cp.toString(16).toUpperCase();
  if ((cp >= 0x202A && cp <= 0x202E) || (cp >= 0x2066 && cp <= 0x2069)) return 'caractère bidi';
  if (cp >= 0x2061 && cp <= 0x2064) return 'opérateur invisible';
  if (cp >= 0x206A && cp <= 0x206F) return 'format déprécié';
  if (cp >= 0xE0000 && cp <= 0xE007F) return 'tag char';
  if (cp >= 0xFE00 && cp <= 0xFE0F) return 'sélecteur de variation';
  if (cp >= 0xFFF9 && cp <= 0xFFFB) return 'annotation interlinéaire';
  if (cp < 0x20 || cp === 0x7F) return 'caractère de contrôle';
  return 'U+' + cp.toString(16).toUpperCase();
}

/* --- Détection chaînes / commentaires (pour le mode « smart » des espaces) --- */

const C_LIKE = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'java', 'kt', 'kts', 'go', 'rs', 'c', 'h',
  'cpp', 'hpp', 'cc', 'hh', 'cxx', 'cs', 'scala', 'swift', 'dart', 'groovy', 'gradle',
  'zig', 'd', 'proto', 'thrift', 'scss', 'less',
]);
const HASH_LANG = new Set([
  'py', 'pyw', 'sh', 'bash', 'zsh', 'fish', 'rb', 'pl', 'pm', 'r', 'jl', 'ex', 'exs',
  'nim', 'cr', 'mk', 'cmake', 'tf', 'tfvars', 'hcl', 'nix', 'coffee', 'ps1', 'psm1', 'psd1',
]);
const HASH_BASE = new Set(['makefile', 'dockerfile', 'rakefile', 'gemfile', 'justfile', 'vagrantfile']);
const Q = '\'"';

function langConfig(base, text) {
  const lower = base.toLowerCase();
  const i = lower.lastIndexOf('.');
  const ext = i > 0 ? lower.slice(i + 1) : '';
  if (C_LIKE.has(ext)) return { line: ['//'], block: ['/*', '*/'], triple: false, quotes: Q + '`' };
  if (ext === 'php') return { line: ['//', '#'], block: ['/*', '*/'], triple: false, quotes: Q };
  if (ext === 'css') return { line: [], block: ['/*', '*/'], triple: false, quotes: Q };
  if (ext === 'json' || ext === 'ipynb') return { line: [], block: null, triple: false, quotes: '"' };
  if (ext === 'jsonc' || ext === 'json5') return { line: ['//'], block: ['/*', '*/'], triple: false, quotes: Q };
  if (HASH_LANG.has(ext) || HASH_BASE.has(lower)) {
    return { line: ['#'], block: null, triple: ext === 'py' || ext === 'pyw', quotes: Q };
  }
  if (ext === 'sql') return { line: ['--'], block: ['/*', '*/'], triple: false, quotes: Q };
  if (ext === 'lua' || ext === 'hs' || ext === 'elm') return { line: ['--'], block: null, triple: false, quotes: Q };
  if (!ext && text && text.startsWith('#!')) {
    const first = text.slice(0, text.indexOf('\n') === -1 ? undefined : text.indexOf('\n'));
    if (/\b(?:node|deno|bun)\b/.test(first)) return { line: ['//'], block: ['/*', '*/'], triple: false, quotes: Q + '`' };
    return { line: ['#'], block: null, triple: /python/.test(first), quotes: Q };
  }
  return null; // balisage / données : on ne remplace que les espaces « parasites »
}

// Masque des positions situées dans une chaîne ou un commentaire. L'état
// (bloc /* */, triple quotes) se propage de ligne en ligne via st.
function protectMask(line, cfg, st) {
  const n = line.length;
  const m = new Uint8Array(n);
  let i = 0;
  let quote = null;
  while (i < n) {
    if (st.inBlock) {
      const end = cfg.block[1];
      const j = line.indexOf(end, i);
      if (j === -1) { m.fill(1, i); break; }
      m.fill(1, i, j + end.length);
      i = j + end.length;
      st.inBlock = false;
      continue;
    }
    if (st.triple) {
      const j = line.indexOf(st.triple, i);
      if (j === -1) { m.fill(1, i); break; }
      m.fill(1, i, j + 3);
      i = j + 3;
      st.triple = null;
      continue;
    }
    const c = line[i];
    if (quote) {
      m[i] = 1;
      if (c === '\\') { if (i + 1 < n) m[i + 1] = 1; i += 2; continue; }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (cfg.triple && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      st.triple = line.substr(i, 3);
      m.fill(1, i, i + 3);
      i += 3;
      continue;
    }
    if (cfg.block && line.startsWith(cfg.block[0], i)) {
      st.inBlock = true;
      m.fill(1, i, i + cfg.block[0].length);
      i += cfg.block[0].length;
      continue;
    }
    let isLineComment = false;
    for (const mk of cfg.line) { if (line.startsWith(mk, i)) { isLineComment = true; break; } }
    if (isLineComment) { m.fill(1, i); break; }
    if (cfg.quotes.includes(c)) { quote = c; m[i] = 1; }
    i++;
  }
  return m;
}

function isWsChar(c) {
  return c === ' ' || c === '\t' || RE_EXOTIC.test(c);
}

// Espaces exotiques. Modes :
//   --keep-nbsp : on ne touche à rien ;
//   --fix-nbsp / --strict : tout est remplacé par un espace simple (code seulement) ;
//   défaut « smart » : on remplace les espaces parasites (indentation, fin de
//   ligne, à côté d'un autre espace) et ceux situés hors chaîne/commentaire
//   dans les langages analysables. Chaînes UI, commentaires et balisage
//   (HTML, YAML, MD…) gardent leurs insécables légitimes.
function fixSpaces(line, ctx, bump) {
  if (!ctx.isCode || ctx.opts.keepNbsp) return line;
  const all = ctx.opts.fixNbsp || ctx.opts.strict;
  // Le masque est calculé à chaque ligne pour propager l'état entre lignes.
  const mask = (!all && ctx.cfg) ? protectMask(line, ctx.cfg, ctx.st) : null;
  if (!RE_EXOTIC.test(line)) return line;

  let end = line.length;
  if (line[end - 1] === '\r') end--;
  let lead = 0;
  while (lead < end && isWsChar(line[lead])) lead++;
  let trail = end;
  while (trail > lead && isWsChar(line[trail - 1])) trail--;
  const wsAt = (k) => k >= 0 && k < end && isWsChar(line[k]);

  let res = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (!RE_EXOTIC.test(ch)) { res += ch; continue; }
    let rep = all;
    if (!rep) {
      const junk = i < lead || i >= trail || wsAt(i - 1) || wsAt(i + 1);
      rep = junk || (ctx.cfg ? !(mask && mask[i]) : false);
    }
    if (rep) { bump(charLabel(ch) + ' -> espace'); res += ' '; }
    else { bump(charLabel(ch) + ' (conservé)'); res += ch; }
  }
  return res;
}

function cleanInvisibleLine(line, ctx, bump) {
  const { isCode, opts } = ctx;
  const strict = opts.strict;

  let out = line.replace(RE_ALWAYS, (m, flag) => {
    if (flag) return m; // drapeau emoji à tag chars : intact
    bump(charLabel(m));
    return '';
  });

  // ZWJ / ZWNJ
  if (strict) {
    out = out.replace(RE_JOINER_ANY, (ch) => { bump(charLabel(ch)); return ''; });
  } else {
    let prev;
    let n = 0;
    do {
      prev = out;
      out = out.replace(RE_JOINER_ASCII, (ch) => { bump(charLabel(ch)); return ''; });
    } while (out !== prev && ++n < 4);
    for (const m of out.matchAll(RE_JOINER_ANY)) bump(charLabel(m[0]) + ' (conservé)');
  }

  // U+00AD, LRM, RLM : légitimes dans la prose (césure, hébreu/arabe).
  const dropProse = isCode || strict;
  out = out.replace(RE_PROSE_SENS, (ch) => {
    if (dropProse) { bump(charLabel(ch)); return ''; }
    bump(charLabel(ch) + ' (conservé)');
    return ch;
  });

  // Sélecteurs de variation.
  if ((opts.stripVs || strict) && isCode) {
    out = out.replace(RE_VS, () => { bump('sélecteur de variation'); return ''; });
  } else {
    for (const _m of out.matchAll(RE_VS)) bump('sélecteur de variation (conservé)');
  }

  return fixSpaces(out, ctx, bump);
}

/* ------------------------------------------------------------------ */
/* Types de fichiers                                                   */
/* ------------------------------------------------------------------ */

const CODE_EXT = new Set([
  'py','pyw','js','mjs','cjs','ts','tsx','jsx','java','kt','kts','go','rs',
  'c','h','cpp','hpp','cc','hh','cxx','cs','php','rb','sh','bash','zsh','fish',
  'ps1','psm1','psd1','sql','html','htm','xhtml','css','scss','sass','less',
  'vue','svelte','astro','xml','xsl','xslt','yaml','yml','toml','ini','cfg',
  'conf','properties','gradle','groovy','scala','swift','dart','lua','r','jl',
  'pl','pm','ex','exs','erl','hrl','hs','elm','clj','cljs','edn','lisp','cl',
  'scm','ml','mli','f90','f95','pas','d','v','sv','vhd','vhdl','asm','s','m',
  'mm','nim','zig','cr','proto','thrift','graphql','gql','cmake','mk','bat',
  'cmd','ahk','ino','coffee','hbs','ejs','pug','jade','twig','liquid','erb',
  'json','jsonc','json5','mdx','ipynb','tf','tfvars','hcl','nix',
]);
const CODE_BASE = new Set([
  'makefile','dockerfile','cmakelists.txt','rakefile','gemfile','justfile',
  'vagrantfile','.gitlab-ci.yml',
]);

function isCodePath(name) {
  const base = name.toLowerCase();
  if (CODE_BASE.has(base)) return true;
  if (base.startsWith('.env')) return true;
  const i = base.lastIndexOf('.');
  if (i <= 0) return false;
  return CODE_EXT.has(base.slice(i + 1));
}

// bin/ et env/ ne sont plus exclus d'office (bin/ contient souvent des sources) ;
// les environnements virtuels sont repérés par leur pyvenv.cfg.
const DIR_EXCLUDE_DEFAULT = new Set([
  '.git', '.svn', '.hg', 'node_modules', 'bower_components', 'vendor',
  'dist', 'build', 'out', 'output', 'target', 'obj',
  'venv', '.venv', '__pycache__', '.mypy_cache', '.pytest_cache',
  'coverage', '.nyc_output', '.next', '.nuxt', '.turbo', '.cache',
  '.angular', '.svelte-kit', '.parcel-cache', '.vite', '.expo', '.dart_tool',
  '.gradle', '.idea', '.terraform', 'Pods', BACKUP_DIRNAME,
]);

/* ------------------------------------------------------------------ */
/* .gitignore (support simplifié)                                      */
/* ------------------------------------------------------------------ */

function escapeRe(s) {
  return s.replace(/[.+^${}()|[\]\\*?\/-]/g, '\\$&');
}

function globToRe(p) {
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') { i++; out += '(?:.*/)?'; } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const j = p.indexOf(']', i + 2);
      if (j === -1) { out += '\\['; continue; }
      let cls = p.slice(i + 1, j);
      if (cls[0] === '!') cls = '^' + cls.slice(1);
      out += '[' + cls.replace(/\\/g, '\\\\') + ']';
      i = j;
    } else if (c === '\\' && i + 1 < p.length) {
      out += escapeRe(p[++i]);
    } else {
      out += escapeRe(c);
    }
  }
  return out;
}

// Renvoie une liste de règles {neg, dirOnly, re} pour un fichier .gitignore
// situé dans le dossier baseRel (relatif à la racine du scan).
function parseGitignore(baseRel, text) {
  const rules = [];
  const prefix = baseRel ? baseRel.split('/').map(escapeRe).join('/') + '/' : '';
  for (const raw of text.split('\n')) {
    let line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    let neg = false;
    let dirOnly = false;
    if (line.startsWith('!')) { neg = true; line = line.slice(1).trim(); }
    if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
    if (!line) continue;
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    const body = globToRe(line);
    let re;
    try {
      if (anchored) {
        re = new RegExp('^' + prefix + body + (dirOnly ? '/?$' : '$'));
      } else {
        re = new RegExp('^' + prefix + '(?:[^/]+/)*' + body + (dirOnly ? '/?$' : '(?:/|$)'));
      }
    } catch { continue; } // motif illisible : ignoré
    rules.push({ neg, dirOnly, re });
  }
  return rules;
}

/* ------------------------------------------------------------------ */
/* Barre de progression (stderr, ligne réécrite)                        */
/* ------------------------------------------------------------------ */

function makeProgress(args) {
  const enabled = !args.quiet && !args.noProgress
    && (Boolean(process.stderr.isTTY) || process.env.AI_CLEAN_PROGRESS === '1');
  if (!enabled) {
    return { index() {}, tick() {}, done() {} };
  }
  process.stderr.on('error', () => {}); // EPIPE (pipe fermé) : on ignore
  let lastLen = 0;
  let lastDraw = 0;
  const t0 = Date.now();
  const fmtDur = (ms) => {
    const s = Math.round(ms / 1000);
    return s < 90 ? `${s}s` : `${Math.round(s / 60)}min`;
  };
  const draw = (line, force = false) => {
    const now = Date.now();
    if (!force && now - lastDraw < 80) return;
    lastDraw = now;
    if (line.length < lastLen) line = line.padEnd(lastLen);
    lastLen = line.length;
    try { process.stderr.write('\r' + line); } catch { /* ignore */ }
  };
  const clear = () => {
    if (!lastLen) return;
    try { process.stderr.write('\r' + ' '.repeat(lastLen) + '\r'); } catch { /* ignore */ }
    lastLen = 0;
  };
  return {
    index(nDirs) {
      // Arbre petit/indexation rapide : ne rien afficher (éviter le clignotement).
      if (Date.now() - t0 < 500) return;
      draw(`  Indexation… ${nDirs} dossier(s)`);
    },
    tick(done, total, current, stats) {
      if (!total) return;
      // Scan < 300 ms : pas de barre, elle ne ferait que clignoter.
      if (Date.now() - t0 < 300) return;
      const pct = Math.floor((done / total) * 100);
      let rel = current;
      if (rel.length > 44) rel = '…' + rel.slice(-43);
      const el = Date.now() - t0;
      let eta = '';
      if (done >= 5 && done < total) {
        eta = ' · ~' + fmtDur((el / done) * (total - done)) + ' rest.';
      }
      draw(`  Scan : ${done}/${total} (${pct}%) · ${stats.lines} ligne(s), ${stats.invis} invis. · ${rel} · ${fmtDur(el)}${eta}`);
    },
    done(total) {
      const el = Date.now() - t0;
      clear();
      if (el >= 2000) {
        process.stderr.write(`  Analyse terminée : ${total} fichier(s) en ${fmtDur(el)}\n`);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Parcours et traitement                                              */
/* ------------------------------------------------------------------ */

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function cleanWatermarks(text, isCode) {
  const lines = text.split(/(?<=\n)/);
  const kept = [];
  const removed = [];
  for (let i = 0; i < lines.length; i++) {
    if (isWatermarkLine(lines[i], isCode)) removed.push({ n: i + 1, line: lines[i] });
    else kept.push(lines[i]);
  }
  if (!removed.length) return { text, removed };
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  let out = kept.join('');
  if (out.length && !out.endsWith('\n')) out += '\n';
  return { text: out, removed };
}

// Écriture atomique (fichier temporaire + rename), permissions conservées.
function writeAtomic(abs, data) {
  let mode;
  try { mode = fs.statSync(abs).mode & 0o7777; } catch { /* nouveau fichier */ }
  const tmp = abs + '.ai-clean.tmp';
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

// Sauvegardes dans <racine>/.ai-clean-backup/<horodatage>/<chemin relatif>.
// Le dossier contient un .gitignore « * » : un `git add .` ne les embarque pas.
function makeBackupWriter(baseDir, enabled) {
  let dir = null;
  let root = null;
  const api = (rel, buf) => {
    if (!enabled) return;
    if (!dir) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      root = path.join(baseDir, BACKUP_DIRNAME);
      dir = path.join(root, stamp);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(root, '.gitignore'), '*\n', 'utf8');
    }
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
  };
  api.dir = () => dir;
  return api;
}

function scanTree(rootDir, args, reportPath, progress) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const dirExclude = new Set(DIR_EXCLUDE_DEFAULT);
  for (const d of args.exclude) dirExclude.add(d);

  const ignoreStack = [];
  function loadRules(relDir) {
    const p = path.join(rootDir, relDir, '.gitignore');
    try {
      const txt = fs.readFileSync(p, 'utf8');
      const rules = parseGitignore(relDir, txt);
      if (rules.length) return rules;
    } catch { /* pas de .gitignore ici */ }
    return null;
  }
  function ignoredNow(relTrail, isDir) {
    let ignored = false;
    for (const group of ignoreStack) {
      for (const r of group) {
        if (r.dirOnly && !isDir) continue;
        if (r.re.test(relTrail)) ignored = !r.neg;
      }
    }
    return ignored;
  }

  // Liste des fichiers à analyser.
  const files = [];
  const rootStat = fs.statSync(rootDir);
  if (rootStat.isFile()) {
    files.push({ rel: path.basename(rootDir), abs: rootDir });
  } else {
    const rootRules = loadRules('');
    if (rootRules) ignoreStack.push(rootRules);
    let nDirs = 0;
    (function rec(relDir) {
      nDirs++;
      progress.index(nDirs);
      let entries;
      try { entries = fs.readdirSync(relDir ? path.join(rootDir, relDir) : rootDir, { withFileTypes: true }); }
      catch { return; }
      for (const e of entries) {
        const rel = relDir ? relDir + '/' + e.name : e.name;
        if (e.isDirectory()) {
          if (dirExclude.has(e.name)) continue;
          if (ignoredNow(rel + '/', true)) continue;
          if (fs.existsSync(path.join(rootDir, rel, 'pyvenv.cfg'))) continue; // environnement virtuel Python
          const rules = loadRules(rel);
          if (rules) { ignoreStack.push(rules); rec(rel); ignoreStack.pop(); }
          else rec(rel);
        } else if (e.isFile()) {
          if (ignoredNow(rel, false)) continue;
          if (args.ext && !args.ext.includes((e.name.toLowerCase().split('.').pop() || ''))) continue;
          if (/\.bak$/i.test(e.name) || /\.ai-clean\.tmp$/.test(e.name)) continue;
          if (e.name === REPORT_NAME || e.name === GIT_CALLBACK_BASENAME) continue;
          const abs = path.join(rootDir, rel);
          if (abs === SELF_PATH || abs === reportPath) continue;
          files.push({ rel, abs });
        }
      }
    })('');
  }

  const backup = makeBackupWriter(rootStat.isFile() ? path.dirname(rootDir) : rootDir, args.backup);

  const changedFiles = [];
  const invisibleTypes = new Map();
  const keptFiles = [];
  let totalKept = 0;
  let scanned = 0;
  let binarySkipped = 0;
  let totalRemovedLines = 0;
  let totalInvisible = 0;
  let writeErrors = 0;

  for (const [fi, f] of files.entries()) {
    progress.tick(fi, files.length, f.rel, { lines: totalRemovedLines, invis: totalInvisible });
    let buf;
    try { buf = fs.readFileSync(f.abs); } catch { continue; }
    if (buf.length > MAX_FILE_BYTES) { binarySkipped++; continue; }
    if (looksBinary(buf)) { binarySkipped++; continue; }
    let text;
    try { text = decoder.decode(buf); } catch { binarySkipped++; continue; }
    scanned++;

    // BOM de début de fichier : mis de côté, remis à l'écriture (sauf --strip-bom).
    let t = text;
    let bom = false;
    if (t.charCodeAt(0) === 0xFEFF) { bom = true; t = t.slice(1); }

    const base = path.basename(f.rel);
    const isCode = isCodePath(base) || t.startsWith('#!');
    const entries = [];
    let removedLines = 0;
    let invisibleCount = 0;
    let keptCountFile = 0;

    if (args.watermarks) {
      const wm = cleanWatermarks(t, isCode);
      if (wm.removed.length) {
        t = wm.text;
        removedLines += wm.removed.length;
        for (const r of wm.removed) entries.push({ type: 'ligne', n: r.n, text: r.line });
      }
    }

    if (args.invisible) {
      const ctx = {
        isCode,
        opts: args,
        cfg: isCode ? langConfig(base, t) : null,
        st: { inBlock: false, triple: null },
      };
      const lines = t.split('\n');
      let touched = false;
      for (let i = 0; i < lines.length; i++) {
        const counts = new Map();
        const bump = (label) => counts.set(label, (counts.get(label) || 0) + 1);
        const out = cleanInvisibleLine(lines[i], ctx, bump);
        let removed = 0;
        const parts = [];
        for (const [label, n] of counts) {
          parts.push(label + ' x' + n);
          invisibleTypes.set(label, (invisibleTypes.get(label) || 0) + n);
          if (label.includes('(conservé)')) keptCountFile += n;
          else removed += n;
        }
        if (out !== lines[i]) {
          invisibleCount += removed;
          entries.push({ type: 'invisible', n: i + 1, detail: parts.join(', ') });
          lines[i] = out;
          touched = true;
        }
      }
      if (touched) t = lines.join('\n');

      if (bom && args.stripBom) {
        bom = false;
        invisibleCount++;
        invisibleTypes.set('BOM / ZWNBSP', (invisibleTypes.get('BOM / ZWNBSP') || 0) + 1);
        entries.push({ type: 'invisible', n: 1, detail: 'BOM / ZWNBSP x1' });
      }
    }

    if (keptCountFile) {
      keptFiles.push({ rel: f.rel, count: keptCountFile });
      totalKept += keptCountFile;
    }

    if (removedLines || invisibleCount) {
      if (args.apply) {
        try {
          backup(f.rel, buf);
          writeAtomic(f.abs, (bom ? '\uFEFF' : '') + t);
        } catch (e) {
          writeErrors++;
          console.error(`ai-clean : écriture impossible pour ${f.rel} : ${e.message}`);
          continue;
        }
      }
      changedFiles.push({
        rel: f.rel,
        removedLines,
        invisibleCount,
        entries: entries.sort((a, b) => a.n - b.n),
      });
      totalRemovedLines += removedLines;
      totalInvisible += invisibleCount;
    }
  }

  progress.done(files.length);

  return {
    scanned, binarySkipped, changedFiles, totalRemovedLines, totalInvisible,
    invisibleTypes, totalKept, keptFiles, writeErrors, backupDir: backup.dir(),
  };
}

/* ------------------------------------------------------------------ */
/* Mode Git : purge des trailers IA dans l'historique                  */
/* ------------------------------------------------------------------ */

const GIT_VENDOR_ERE = 'claude|anthropic|chatgpt|openai|gpt-?[0-9]|copilot|gemini|cursor|windsurf|codeium|deepseek|qwen|llama|mistral|perplexity';
// Motifs (regex étendues POSIX, insensibles à la casse) pour repérer les commits.
const GIT_GREPS = [
  '^[^[:alnum:]]{0,12}(co-?generated|generated|made|written|created|built)[[:space:]]+(with|by|using)[[:space:]].*(' + GIT_VENDOR_ERE + ')',
  '^[^[:alnum:]]{0,12}g(é|e)n(é|e)r(é|e)[[:space:]]+avec[[:space:]].*(' + GIT_VENDOR_ERE + ')',
  '^[[:space:]]*(co-?authored-?by|assisted-?by)[[:space:]]*[:-]?[[:space:]]*(claude|anthropic|chatgpt|openai|github copilot|copilot|gemini|cursor|windsurf|codeium)',
  '^[[:space:]]*claude-session[[:space:]]*:[[:space:]]*https?://claude\\.ai/code/',
];

// Callback Python exécuté par git filter-repo (commit.message est un bytes).
// Chaque motif exige un vendeur IA : « Auto-generated with protoc » reste intact.
const PY_CALLBACK = String.raw`import re as _re
_V = br"(?:claude|anthropic|chatgpt|openai|gpt-?\d|copilot|gemini|cursor|windsurf|codeium|deepseek|qwen|llama|mistral|perplexity)"
_PATS = [
    br"(?im)^[ \t]*(?:co-?authored-?by|assisted-?by)[ \t]*[:\-]?[ \t]*(?:claude|anthropic|chatgpt|openai|github copilot|copilot|gemini|cursor|windsurf|codeium)[^\n]*\n?",
    br"(?im)^[ \t]*claude-session[ \t]*:[ \t]*https?://claude\.ai/code/[^\n]*\n?",
    br"(?im)^[^\w\n]{0,12}(?:co-?generated|generated|made|written|created|built)[ \t]+(?:with|by|using)\b[^\n]*" + _V + br"[^\n]*\n?",
    br"(?im)^[^\w\n]{0,12}g(?:\xc3\xa9|e)n(?:\xc3\xa9|e)r(?:\xc3\xa9|e)[ \t]+avec\b[^\n]*" + _V + br"[^\n]*\n?",
]
_o = commit.message
_m = _o
for _p in _PATS:
    _m = _re.sub(_p, b"", _m)
if _m != _o:
    _m = _re.sub(br"\n{3,}", b"\n\n", _m).rstrip() + b"\n"
    if not _m.strip():
        _m = _o
commit.message = _m`;

function gitMode(rootDir, args, gitInfo) {
  const cwd = fs.statSync(rootDir).isFile() ? path.dirname(rootDir) : rootDir;
  const g = (argv, opts = {}) => spawnSync('git', argv, {
    cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts,
  });

  const top = g(['rev-parse', '--show-toplevel']);
  if (top.error || top.status !== 0 || !top.stdout) {
    gitInfo.error = top.error ? 'git introuvable' : 'pas un dépôt Git';
    console.error(`ai-clean [git] : ${gitInfo.error}.`);
    return;
  }
  const topDir = top.stdout.trim();

  // 1. Lister les commits concernés.
  const logArgs = ['log', '--all', '-i', '-E'];
  for (const p of GIT_GREPS) logArgs.push('--grep=' + p);
  logArgs.push('--format=%h%x09%s');
  const r = g(logArgs);
  const seen = new Map();
  if (r.status === 0 && r.stdout) {
    for (const l of r.stdout.split('\n')) {
      const line = l.trim();
      if (!line) continue;
      const idx = line.indexOf('\t');
      if (idx > 0) seen.set(line.slice(0, idx), line.slice(idx + 1));
    }
  }
  gitInfo.commits = [...seen.entries()].map(([h, s]) => ({ h, s }));

  if (!seen.size) {
    console.log('ai-clean [git] : aucun commit avec signature IA détecté.');
    return;
  }
  console.log(`ai-clean [git] : ${seen.size} commit(s) avec signature IA :`);
  for (const [h, s] of seen.entries()) console.log(`  ${h}  ${s}`);

  if (!args.apply) {
    console.log("ai-clean [git] : dry-run — relance avec --git --apply pour réécrire l'historique.");
    if (args.gitBackup) console.log('ai-clean [git] : un clone miroir de sauvegarde sera créé à côté du dépôt avant la réécriture.');
    else console.log('ai-clean [git] : ATTENTION : --no-git-backup, aucune sauvegarde ne sera créée.');
    return;
  }

  // 2. Sécurité : aucune modification non commitée sur les fichiers suivis
  //    (filter-repo fait un reset --hard). Les fichiers non suivis ne gênent pas.
  const st = g(['status', '--porcelain', '--untracked-files=no']);
  if (st.stdout && st.stdout.trim()) {
    gitInfo.error = 'modifications non commitées';
    console.error('ai-clean [git] : commit ou stash tes changements avant --git --apply (fichiers suivis modifiés).');
    return;
  }

  // 3. git filter-repo disponible ?
  const ver = g(['filter-repo', '--version']);
  if (ver.status !== 0) {
    gitInfo.error = 'git-filter-repo absent';
    const cbPath = path.join(topDir, GIT_CALLBACK_BASENAME);
    try { fs.writeFileSync(cbPath, PY_CALLBACK, 'utf8'); gitInfo.callbackPath = cbPath; } catch { /* ignore */ }
    console.error('ai-clean [git] : git-filter-repo introuvable.');
    console.error('  Installation : pip3 install git-filter-repo   (ou brew install git-filter-repo)');
    if (gitInfo.callbackPath) {
      console.error('  Puis, à la racine du dépôt :');
      console.error(`    git filter-repo --force --commit-callback "$(cat ${GIT_CALLBACK_BASENAME})"`);
      console.error('  (le callback a été écrit dans ' + GIT_CALLBACK_BASENAME + ' ; supprime-le ensuite)');
    }
    return;
  }

  // 4. Sauvegarde : clone miroir (git filter-repo réécrit TOUTES les refs, y
  //    compris une éventuelle branche de secours ; seul un clone externe protège).
  if (args.gitBackup) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(path.dirname(topDir), `${path.basename(topDir)}-backup-ai-clean-${stamp}.git`);
    const bk = g(['clone', '--mirror', '--no-hardlinks', topDir, backupPath]);
    if (bk.status !== 0) {
      gitInfo.error = 'sauvegarde miroir impossible';
      console.error('ai-clean [git] : clone miroir impossible, historique intact :\n' + (bk.stderr || '').trim());
      return;
    }
    gitInfo.backupPath = backupPath;
    console.log(`ai-clean [git] : sauvegarde miroir : ${backupPath}`);
  }

  // 5. Mémoriser les remotes (filter-repo supprime « origin »).
  const remotes = [];
  const cfg = g(['config', '--get-regexp', '^remote\\..*\\.url$']);
  if (cfg.status === 0 && cfg.stdout) {
    for (const l of cfg.stdout.split('\n')) {
      const m = /^remote\.(.+)\.url\s+(.+)$/.exec(l.trim());
      if (m) remotes.push({ name: m[1], url: m[2] });
    }
  }

  // 6. Réécrire l'historique.
  const run = g(['filter-repo', '--force', '--commit-callback', PY_CALLBACK]);
  if (run.status !== 0) {
    gitInfo.error = (run.stderr || 'échec filter-repo').trim();
    console.error('ai-clean [git] : échec de git filter-repo :\n' + gitInfo.error);
    return;
  }
  gitInfo.rewrote = true;

  // 7. Restaurer les remotes supprimés.
  const nowRemotes = new Set((g(['remote']).stdout || '').split('\n').map((s) => s.trim()).filter(Boolean));
  for (const rm of remotes) {
    if (!nowRemotes.has(rm.name)) {
      const add = g(['remote', 'add', rm.name, rm.url]);
      if (add.status === 0) (gitInfo.restoredRemotes = gitInfo.restoredRemotes || []).push(rm.name);
    }
  }

  console.log('ai-clean [git] : historique réécrit — les hashes ont changé.');
  if (remotes.length) {
    const name = remotes[0].name;
    console.log('ai-clean [git] : publication (préviens tes collaborateurs) :');
    console.log(`    git fetch ${name}`);
    console.log(`    git push --force-with-lease --all ${name}`);
    console.log(`    git push --force-with-lease --tags ${name}`);
  }
}

/* ------------------------------------------------------------------ */
/* Rapport Markdown                                                    */
/* ------------------------------------------------------------------ */

function sanitizeMd(s) {
  return s.replace(/`/g, "'").trim();
}

function buildReportMd(run, args, root, gitInfo) {
  const L = [];
  L.push('# ai-clean — rapport de nettoyage', '');
  L.push(`- Version : ${VERSION}`);
  L.push(`- Date : ${new Date().toLocaleString('fr-FR')}`);
  L.push(`- Répertoire : \`${root}\``);
  L.push(`- Mode : **${args.apply ? 'apply (fichiers écrits)' : 'dry-run (aucune écriture)'}**`);
  L.push(`- Fichiers parcourus : ${run.scanned} · binaires/non-UTF8 ignorés : ${run.binarySkipped} · fichiers concernés : ${run.changedFiles.length}`);
  L.push(`- Lignes d'attribution supprimées : ${run.totalRemovedLines} · caractères invisibles traités : ${run.totalInvisible}`);
  if (run.backupDir) L.push(`- Sauvegardes des fichiers modifiés : \`${run.backupDir}\``);
  if (run.invisibleTypes && run.invisibleTypes.size) {
    const sorted = [...run.invisibleTypes.entries()].sort((a, b) => b[1] - a[1]);
    L.push('- Types de caractères invisibles : ' + sorted.map(([k, v]) => `${k} x${v}`).join(', '));
  }
  L.push('');
  if (!run.changedFiles.length) {
    L.push('Aucune signature IA ni caractère invisible à modifier.', '');
  }
  for (const f of run.changedFiles) {
    L.push(`## \`${f.rel}\``, '');
    for (const e of f.entries) {
      if (e.type === 'ligne') L.push(`- L${e.n} — ligne supprimée : \`${sanitizeMd(e.text)}\``);
      else L.push(`- L${e.n} — caractères invisibles : ${e.detail}`);
    }
    if (f.removedLines && f.invisibleCount) {
      L.push('');
      L.push("_Les numéros de ligne des caractères invisibles sont donnés après suppression des lignes d'attribution._");
    }
    L.push('');
  }
  if (run.keptFiles && run.keptFiles.length) {
    L.push('## Caractères ambigus conservés', '');
    L.push('Sélecteurs de variation (emojis), ZWJ/ZWNJ utiles, LRM/RLM et traits d\'union conditionnels dans la prose, espaces insécables dans les chaînes, commentaires et balisage : légitimes, laissés en place. Options `--strip-vs`, `--fix-nbsp` ou `--strict` pour les traiter malgré tout.', '');
    for (const v of run.keptFiles) L.push(`- \`${v.rel}\` : ${v.count}`);
    L.push('');
  }
  if (gitInfo) {
    L.push('## Historique Git', '');
    if (gitInfo.error) L.push(`- Statut : ${gitInfo.error}`);
    if (gitInfo.commits && gitInfo.commits.length) {
      L.push(`- Commits concernés : ${gitInfo.commits.length}`);
      for (const c of gitInfo.commits) L.push(`  - ${c.h} ${sanitizeMd(c.s)}`);
    } else {
      L.push('- Aucun commit concerné.');
    }
    if (gitInfo.backupPath) L.push(`- Sauvegarde miroir : \`${gitInfo.backupPath}\``);
    if (gitInfo.rewrote) L.push('- Historique réécrit (git filter-repo) : hashes changés, force-push requis.');
    if (gitInfo.restoredRemotes && gitInfo.restoredRemotes.length) L.push(`- Remotes restaurés : ${gitInfo.restoredRemotes.join(', ')}`);
    if (gitInfo.callbackPath) L.push(`- Callback écrit dans : \`${gitInfo.callbackPath}\``);
    L.push('');
  }
  return L.join('\n') + '\n';
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const a = {
    dir: '.', apply: false, git: false, backup: true, gitBackup: true, invisible: true,
    watermarks: true, report: true, reportPath: null, exclude: [], ext: null,
    keepNbsp: false, fixNbsp: false, stripVs: false, stripBom: false, strict: false,
    check: false, quiet: false, noProgress: false, help: false, version: false,
  };
  for (const t of argv) {
    if (t === '--apply') a.apply = true;
    else if (t === '--git') a.git = true;
    else if (t === '--no-backup') a.backup = false;
    else if (t === '--no-git-backup') a.gitBackup = false;
    else if (t === '--no-invisible') a.invisible = false;
    else if (t === '--no-watermarks') a.watermarks = false;
    else if (t === '--no-report') a.report = false;
    else if (t === '--quiet' || t === '-q') a.quiet = true;
    else if (t === '--no-progress') a.noProgress = true;
    else if (t === '--no-color') { /* accepté, sans effet */ }
    else if (t === '--help' || t === '-h') a.help = true;
    else if (t === '--version') a.version = true;
    else if (t.startsWith('--report=')) a.reportPath = t.slice(9);
    else if (t === '--keep-nbsp') a.keepNbsp = true;
    else if (t === '--fix-nbsp') a.fixNbsp = true;
    else if (t === '--strip-vs') a.stripVs = true;
    else if (t === '--strip-bom') a.stripBom = true;
    else if (t === '--strict') a.strict = true;
    else if (t === '--check') a.check = true;
    else if (t.startsWith('--exclude=')) a.exclude.push(...t.slice(10).split(',').map((s) => s.trim()).filter(Boolean));
    else if (t.startsWith('--ext=')) a.ext = t.slice(6).split(',').map((s) => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
    else if (t.startsWith('--')) { console.error(`Option inconnue : ${t} (voir --help)`); process.exit(1); }
    else a.dir = t;
  }
  return a;
}

function printHelp() {
  console.log(`ai-clean v${VERSION} — nettoie les signatures d'IA et les caractères invisibles

USAGE
  node ai-clean.mjs [répertoire] [options]

OPTIONS
  --apply              écrit les modifications (défaut : dry-run)
  --git                purge aussi les trailers IA de l'historique Git
  --no-backup          pas de sauvegarde des fichiers modifiés
  --no-git-backup      pas de clone miroir avant réécriture de l'historique
  --no-invisible       ignore les caractères invisibles
  --no-watermarks      ignore les lignes d'attribution IA
  --no-report          n'écrit pas le rapport Markdown
  --report=<chemin>    chemin du rapport (défaut : ai-clean-report.md)
  --exclude=a,b        dossiers exclus supplémentaires
  --ext=py,js          scan limité à ces extensions
  --keep-nbsp          ne touche jamais aux espaces insécables / exotiques
  --fix-nbsp           remplace tous les espaces exotiques dans le code (v1.3)
  --strip-vs           retire aussi les sélecteurs de variation (code)
  --strip-bom          retire aussi le BOM de début de fichier
  --strict             tout nettoyer, comme en v1.3 (ZWJ/ZWNJ, LRM/RLM, U+00AD, VS, espaces)
  --check              code de sortie 2 si quelque chose est détecté (CI)
  --quiet              sortie minimale
  --no-progress        pas de barre de progression (auto si terminal interactif)
  --version, --help

EXEMPLES
  node ai-clean.mjs ./mon-repo
  node ai-clean.mjs ./mon-repo --apply
  node ai-clean.mjs ./mon-repo --git --apply
  node ai-clean.mjs ./mon-repo --apply --exclude=gen,archives --ext=py,js`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }
  if (args.version) { console.log('ai-clean v' + VERSION); return; }

  const root = path.resolve(args.dir);
  if (!fs.existsSync(root)) { console.error('Chemin introuvable : ' + root); process.exit(1); }

  // L'historique Git est traité EN PREMIER : ses vérifications (arbre propre,
  // filter-repo, sauvegarde) doivent précéder toute écriture de fichier.
  let gitInfo = null;
  if (args.git) {
    gitInfo = {};
    gitMode(root, args, gitInfo);
    if (args.apply && gitInfo.error) {
      console.error('ai-clean : arrêt — aucun fichier n\'a été modifié.');
      process.exit(1);
    }
  }

  const reportPath = path.resolve(args.reportPath || REPORT_NAME);
  const progress = makeProgress(args);
  const run = scanTree(root, args, reportPath, progress);

  if (args.report) {
    try { fs.writeFileSync(reportPath, buildReportMd(run, args, root, gitInfo), 'utf8'); }
    catch (e) { console.error('Rapport non écrit : ' + e.message); }
  }

  // Résumé terminal.
  const P = (...s) => { if (!args.quiet) console.log(...s); };
  P(`ai-clean v${VERSION} — ${args.apply ? 'APPLY' : 'dry-run'} — ${root}`);
  P(`  Parcourus : ${run.scanned} fichier(s) (ignorés binaire/non-UTF8 : ${run.binarySkipped})`);
  P(`  Concernés : ${run.changedFiles.length} fichier(s), ${run.totalRemovedLines} ligne(s) d'attribution, ${run.totalInvisible} caractère(s) invisible(s)`);
  if (run.invisibleTypes && run.invisibleTypes.size) {
    const sorted = [...run.invisibleTypes.entries()].sort((a, b) => b[1] - a[1]);
    P(`  Détail : ${sorted.map(([k, v]) => `${k} x${v}`).join(', ')}`);
  }
  if (run.totalKept > 0) {
    P(`  Info : ${run.totalKept} caractère(s) ambigu(s) conservé(s) dans ${run.keptFiles.length} fichier(s) (emojis, insécables de chaînes UI…) — voir le rapport`);
  }
  for (const f of run.changedFiles) {
    P(`    - ${f.rel} : ${f.removedLines} ligne(s), ${f.invisibleCount} invisible(s)`);
  }
  if (run.writeErrors) console.error(`  ${run.writeErrors} fichier(s) non écrit(s) (erreurs ci-dessus).`);
  const gitFound = Boolean(gitInfo && gitInfo.commits && gitInfo.commits.length);
  if (!args.apply && (run.changedFiles.length || gitFound)) {
    P(`  Dry-run : relance avec --apply pour écrire (sauvegardes dans ${BACKUP_DIRNAME}/).`);
  }
  if (args.apply && run.backupDir) P(`  Sauvegardes : ${run.backupDir}`);
  if (args.report) P(`  Rapport : ${reportPath}`);
  if (!args.quiet) {
    console.log('  Prévention : {"attribution": {"commit": "", "pr": "", "sessionUrl": false}} dans ~/.claude/settings.json');
    console.log('  (ou <projet>/.claude/settings.json) évite l\'ajout des signatures par Claude Code dès la source.');
  }
  if (args.check && (run.changedFiles.length || gitFound)) process.exitCode = 2;
}

export {
  isWatermarkLine, cleanInvisibleLine, cleanWatermarks, langConfig, protectMask,
  parseGitignore, isCodePath, PY_CALLBACK, GIT_GREPS, VERSION,
};

let isMain = false;
try { isMain = Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === SELF_PATH; } catch { /* ignore */ }

if (isMain) {
  try {
    main();
  } catch (e) {
    console.error('ai-clean : erreur : ' + (e && e.stack || e));
    process.exit(1);
  }
}
