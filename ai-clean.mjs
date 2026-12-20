#!/usr/bin/env node
/**
 * ai-clean.mjs v1.3.0 — Nettoyeur de signatures d'IA dans un dépôt de code.
 *
 * Supprime :
 *   1. les lignes d'attribution IA dans les fichiers sources
 *      (« Generated with Claude Code », « Co-Authored-By: Claude »,
 *       « Généré avec ChatGPT », « Written by Copilot », etc.) ;
 *   2. les caractères invisibles parasites ou dangereux (zero-width, bidi,
 *      tag chars, BOM, insécables dans le code — cf. attaque « Trojan Source »).
 *
 * Usage :
 *   node ai-clean.mjs [répertoire] [options]
 *
 * Options :
 *   --apply              écrit réellement les modifications (défaut : dry-run)
 *   --git                traite aussi l'historique Git (trailers de commits)
 *   --no-backup          ne pas créer de copies .bak en mode --apply
 *   --no-invisible       ne pas toucher aux caractères invisibles
 *   --no-report          ne pas écrire le rapport Markdown
 *   --report=<chemin>    chemin du rapport (défaut : ai-clean-report.md)
 *   --exclude=a,b,c      dossiers exclus en plus des exclusions standard
 *   --ext=py,js          limiter le scan à certaines extensions
 *   --keep-nbsp          ne pas convertir les espaces insécables en espace simple
 *                        (utile pour les chaînes UI françaises)
 *   --strip-vs           retirer aussi les sélecteurs de variation (émojis)
 *   --quiet              sortie terminale minimale
 *   --no-progress        pas de barre de progression (auto si terminal interactif)
 *   --version, --help
 *
 * Dry-run par défaut : aucune écriture sans --apply. Voir README.md.
 * Prévention : "includeCoAuthoredBy": false dans settings.json (Claude Code).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF_PATH = fileURLToPath(import.meta.url);
const VERSION = '1.3.0';
const REPORT_NAME = 'ai-clean-report.md';
const GIT_CALLBACK_BASENAME = '.ai-clean-commit-callback.py';
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* Motifs de signatures IA                                             */
/* ------------------------------------------------------------------ */

// Vendeurs IA stricts (noms explicites).
const STRICT = 'claude(?:\\s*code)?|anthropic|chatgpt|openai|gpt-?\\d(?:\\.\\d+)?|\\bgpt\\b|copilot|gemini|cursor|windsurf|codeium|deepseek|grok|qwen\\d?|llama|mistral|perplexity|llm';
// Vendeurs + mentions génériques (« AI », « LLM »…).
const VENDORS = STRICT + '|\\bai\\b';

const ACTIONS = String.raw`co-?generated|co-?created|co-?written|co-?produced|co-?designed|generated|created|written|produced|built|coded|developed|implemented|refactored|reviewed|debugged|fixed|edited|modified|designed|assisted|powered|maintained|helped|writ|généré|créé|écrit|codé|développé|refactoré|corrigé|assisté|réalisé|rédigé|traduit`;

const CONNECT = String.raw`with|by|using|via|avec|par|grâce\s+à`;

// « <action> ... <connecteur> ... <vendeur> » (ex. « Generated with Claude Code »).
const RE_CORE = new RegExp(
  '\\b(?:' + ACTIONS + ').{0,120}?\\b(?:' + CONNECT + ')\\b.{0,80}?\\b(?:' + VENDORS + ')',
  'iu'
);
// Ordre inverse (ex. « Claude a refactoré ce module »).
const RE_CORE_INV = new RegExp(
  '\\b(?:' + VENDORS + ')\\b.{0,80}?\\b(?:' + ACTIONS + ')',
  'iu'
);
const RE_ANY_VENDOR = new RegExp('\\b(?:' + VENDORS + ')', 'iu');
const RE_STRICT = new RegExp('\\b(?:' + STRICT + ')', 'iu');

// Trailers de commit retrouvés dans des fichiers (.patch, notes, README…),
// éventuellement préfixés par un marqueur de commentaire.
const RE_COAUTH = new RegExp(
  String.raw`^\s*(?:\/\/+|#+|\*+|<!--|--+|;+|%+|\+|>)?\s*(?:co-?authored-?by|assisted-?by)\s*[:\-\uFF1A]?\s*(?:claude|anthropic|chatgpt|openai|github copilot|copilot|gemini|cursor|windsurf|codeium|noreply@anthropic\.com)`,
  'iu'
);
// Pieds de page type Claude Code (« Generated with ... », « Généré avec ... »).
const RE_FOOTER = /^\s*.{0,10}?(?:generated with|généré avec|made with|écrit avec)/iu;
// Lien présent uniquement dans le footer officiel de Claude Code.
const RE_LINK = /claude\.com\/claude-code/i;
// Balise meta generator.
const RE_META = /<meta[^>]+name\s*=\s*["']generator["'][^>]*content\s*=\s*["'][^"']*(?:claude|chatgpt|openai|gemini|copilot|\bai\b)/i;
// Fichiers « auto-générés » légitimes : on ne touche pas à leur bannière
// (protoc, do not edit, codegen…) sauf si un vendeur IA strict est nommé.
const RE_GUARD = /\b(?:do\s*not\s*edit|protoc|protocol\s+buffer|grpc|thrift|antlr|bison|flatbuffers|swagger|openapi|xsd|protobuf|terraform|helm|bazel|cmake|meson|gettext|django|rails|laravel|graphql-codegen|openapi-generator|swagger-codegen|prisma|build_runner|json_serializable|freezed|twirp|connectrpc|wire|compiler|code\s*generator|auto-?generated)\b/i;

function isWatermarkLine(line) {
  const t = line.trimEnd();
  if (!t.trim()) return false;
  if (RE_COAUTH.test(t)) return true;
  if (RE_LINK.test(t)) return true;
  if (RE_META.test(t)) return true;
  const strict = RE_STRICT.test(t);
  const generic = RE_ANY_VENDOR.test(t);
  if (!strict && !generic) return false;
  if (RE_CORE.test(t) || RE_CORE_INV.test(t)) {
    return strict ? true : !RE_GUARD.test(t);
  }
  if (RE_FOOTER.test(t)) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Caractères invisibles                                               */
/* ------------------------------------------------------------------ */

// Zero-width, bidi, tag chars, format déprécié, BOM, contrôles (hors \t \n \r).
const RE_INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u2060-\u2065\u206A-\u206F\u202A-\u202E\u2066-\u2069\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
// Sélecteurs de variation : conservés par défaut (rendu des émojis) ;
// retirés dans le code seulement avec --strip-vs.
const RE_VS = /[\uFE00-\uFE0F]/gu;
// Espaces Unicode exotiques : remplacés par un espace simple, code seulement
// (dans la prose française, l'insécable est de la typographie légitime).
const RE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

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
  if (cp >= 0x206A && cp <= 0x206F) return 'format déprécié';
  if (cp >= 0xE0000 && cp <= 0xE007F) return 'tag char';
  if (cp >= 0xFE00 && cp <= 0xFE0F) return 'sélecteur de variation';
  if (cp >= 0xFFF9 && cp <= 0xFFFB) return 'annotation interlinéaire';
  if (cp < 0x20 || cp === 0x7F) return 'caractère de contrôle';
  return 'U+' + cp.toString(16).toUpperCase();
}

function cleanInvisibleLine(line, isCode, bump, keepNbsp, stripVs) {
  let out = line.replace(RE_INVISIBLE, (ch) => { bump(charLabel(ch)); return ''; });
  if (stripVs && isCode) {
    // Retrait explicite demandé (--strip-vs), code seulement.
    out = out.replace(RE_VS, () => { bump('sélecteur de variation'); return ''; });
  } else {
    // U+FE0F/U+FE0E servent au rendu des émojis (ex. « warning », « check »)
    // dans les chaînes UI et commentaires : intentionnels, on les compte
    // mais on ne modifie rien.
    for (const _m of out.matchAll(RE_VS)) bump('sélecteur de variation (conservé)');
  }
  if (isCode && !keepNbsp) {
    out = out.replace(RE_SPACES, (ch) => { bump(charLabel(ch) + ' -> espace'); return ' '; });
  }
  return out;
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

const DIR_EXCLUDE_DEFAULT = new Set([
  '.git', '.svn', '.hg', 'node_modules', 'bower_components', 'vendor',
  'dist', 'build', 'out', 'output', 'target', 'bin', 'obj',
  'venv', '.venv', 'env', '__pycache__', '.mypy_cache', '.pytest_cache',
  'coverage', '.nyc_output', '.next', '.nuxt', '.turbo', '.cache',
  '.angular', '.svelte-kit', '.parcel-cache', '.vite', '.expo', '.dart_tool',
  '.gradle', '.idea', '.terraform', 'Pods',
]);

/* ------------------------------------------------------------------ */
/* .gitignore (support simplifié)                                      */
/* ------------------------------------------------------------------ */

function escapeRe(s) {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRe(p) {
  return p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*');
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
    if (anchored) {
      re = new RegExp('^' + prefix + body + (dirOnly ? '/?$' : '$'));
    } else {
      re = new RegExp('^' + prefix + '(?:[^/]+/)*' + body + (dirOnly ? '/?$' : '(?:/|$)'));
    }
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

function cleanWatermarks(text) {
  const lines = text.split(/(?<=\n)/);
  const kept = [];
  const removed = [];
  for (let i = 0; i < lines.length; i++) {
    if (isWatermarkLine(lines[i])) removed.push({ n: i + 1, line: lines[i] });
    else kept.push(lines[i]);
  }
  if (!removed.length) return { text, removed };
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  let out = kept.join('');
  if (out.length && !out.endsWith('\n')) out += '\n';
  return { text: out, removed };
}

function scanTree(rootDir, args, reportPath, progress) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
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
          const rules = loadRules(rel);
          if (rules) { ignoreStack.push(rules); rec(rel); ignoreStack.pop(); }
          else rec(rel);
        } else if (e.isFile()) {
          if (ignoredNow(rel, false)) continue;
          if (args.ext && !args.ext.includes((e.name.toLowerCase().split('.').pop() || ''))) continue;
          if (/\.bak$/i.test(e.name)) continue;
          if (e.name === REPORT_NAME || e.name === GIT_CALLBACK_BASENAME) continue;
          const abs = path.join(rootDir, rel);
          if (abs === SELF_PATH || abs === reportPath) continue;
          files.push({ rel, abs });
        }
      }
    })('');
  }

  const changedFiles = [];
  const invisibleTypes = new Map();
  const vsFiles = [];
  let totalVs = 0;
  let scanned = 0;
  let binarySkipped = 0;
  let totalRemovedLines = 0;
  let totalInvisible = 0;

  for (const [fi, f] of files.entries()) {
    progress.tick(fi, files.length, f.rel, { lines: totalRemovedLines, invis: totalInvisible });
    let buf;
    try { buf = fs.readFileSync(f.abs); } catch { continue; }
    if (buf.length > MAX_FILE_BYTES) { binarySkipped++; continue; }
    if (looksBinary(buf)) { binarySkipped++; continue; }
    let text;
    try { text = decoder.decode(buf); } catch { binarySkipped++; continue; }
    scanned++;

    const isCode = isCodePath(path.basename(f.rel));
    const entries = [];
    let removedLines = 0;
    let invisibleCount = 0;
    let vsCountFile = 0;
    let t = text;

    if (args.watermarks) {
      const wm = cleanWatermarks(t);
      if (wm.removed.length) {
        t = wm.text;
        removedLines += wm.removed.length;
        for (const r of wm.removed) entries.push({ type: 'ligne', n: r.n, text: r.line });
      }
    }

    if (args.invisible) {
      const lines = t.split('\n');
      let touched = false;
      for (let i = 0; i < lines.length; i++) {
        const counts = new Map();
        const bump = (label) => counts.set(label, (counts.get(label) || 0) + 1);
        const out = cleanInvisibleLine(lines[i], isCode, bump, args.keepNbsp, args.stripVs);
        let removed = 0;
        const parts = [];
        for (const [label, n] of counts) {
          parts.push(label + ' x' + n);
          invisibleTypes.set(label, (invisibleTypes.get(label) || 0) + n);
          if (label.includes('(conservé)')) vsCountFile += n;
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
    }

    if (vsCountFile) {
      vsFiles.push({ rel: f.rel, count: vsCountFile });
      totalVs += vsCountFile;
    }

    if (removedLines || invisibleCount) {
      if (args.apply) {
        if (args.backup) fs.writeFileSync(f.abs + '.bak', buf);
        fs.writeFileSync(f.abs, t, 'utf8');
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

  return { scanned, binarySkipped, changedFiles, totalRemovedLines, totalInvisible, invisibleTypes, totalVs, vsFiles };
}

/* ------------------------------------------------------------------ */
/* Mode Git : purge des trailers IA dans l'historique                  */
/* ------------------------------------------------------------------ */

const GREPS = [
  'co-authored-by: claude', 'co-authored-by: anthropic', 'co-authored-by: chatgpt',
  'co-authored-by: openai', 'co-authored-by: copilot', 'co-authored-by: gemini',
  'co-authored-by: cursor', 'co-authored-by: windsurf', 'co-authored-by: codeium',
  'assisted-by:', 'generated with', 'généré avec', 'claude.com/claude-code',
];

// Callback Python exécuté par git filter-repo (commit.message est un bytes).
const PY_CALLBACK = String.raw`import re as _re
_PATS = [
    br"(?im)^\s*(?:co-?authored-?by|assisted-?by)\s*[:\-]?\s*(?:claude|anthropic|chatgpt|openai|github copilot|copilot|gemini|cursor|windsurf|codeium)[^\n]*\n?",
    br"(?im)^[^\n]{0,6}generated with[^\n]*\n?",
    b"(?im)^[^\n]{0,6}g\xc3\xa9n\xc3\xa9r\xc3\xa9 avec[^\n]*\n?",
    br"(?im)^[^\n]*claude\.com/claude-code[^\n]*\n?",
]
_m = commit.message
for _p in _PATS:
    _m = _re.sub(_p, b"", _m)
_m = _re.sub(br"\n{3,}", b"\n\n", _m)
commit.message = _m`;

function gitMode(rootDir, args, gitInfo) {
  const cwd = fs.statSync(rootDir).isFile() ? path.dirname(rootDir) : rootDir;
  const g = (argv, opts = {}) => spawnSync('git', argv, { cwd, encoding: 'utf8', ...opts });

  const top = g(['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !top.stdout) {
    gitInfo.error = 'pas un dépôt Git';
    console.error('ai-clean [git] : pas un dépôt Git — mode --git ignoré.');
    return;
  }

  // 1. Lister les commits concernés.
  const seen = new Map();
  for (const gp of GREPS) {
    const r = g(['log', '--all', '-i', '--grep=' + gp, '--format=%h%x09%s']);
    if (r.status !== 0 || !r.stdout) continue;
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
    console.log('ai-clean [git] : conseil : crée une branche de secours avant (git branch backup-avant-nettoyage).');
    return;
  }

  // 2. Sécurité : arbre de travail propre.
  const st = g(['status', '--porcelain']);
  if (st.stdout && st.stdout.trim()) {
    gitInfo.error = 'arbre de travail sale';
    console.error('ai-clean [git] : commit ou stash tes changements avant --git --apply (arbre sale).');
    return;
  }

  // 3. git filter-repo dispo ?
  const ver = g(['filter-repo', '--version']);
  const cbPath = path.join(top.stdout.trim(), GIT_CALLBACK_BASENAME);
  fs.writeFileSync(cbPath, PY_CALLBACK, 'utf8');
  gitInfo.callbackPath = cbPath;
  if (ver.status !== 0) {
    gitInfo.error = 'git-filter-repo absent';
    console.error('ai-clean [git] : git-filter-repo introuvable.');
    console.error('  Installation : pip3 install git-filter-repo   (ou brew install git-filter-repo)');
    console.error('  Puis, à la racine du dépôt :');
    console.error(`    git filter-repo --force --commit-callback "$(cat ${GIT_CALLBACK_BASENAME})"`);
    console.error('  (le callback a été écrit dans ' + GIT_CALLBACK_BASENAME + ')');
    return;
  }

  // 4. Réécrire l'historique.
  const run = g(['filter-repo', '--force', '--commit-callback', PY_CALLBACK]);
  if (run.status !== 0) {
    gitInfo.error = (run.stderr || 'échec filter-repo').trim();
    console.error('ai-clean [git] : échec de git filter-repo :\n' + gitInfo.error);
    return;
  }
  gitInfo.rewrote = true;
  console.log('ai-clean [git] : historique réécrit — les hashes ont changé.');
  console.log('ai-clean [git] : publication : git push --force-with-lease (préviens tes collaborateurs).');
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
  L.push(`- Date : ${new Date().toLocaleString('fr-FR')}`);
  L.push(`- Répertoire : \`${root}\``);
  L.push(`- Mode : **${args.apply ? 'apply (fichiers écrits)' : 'dry-run (aucune écriture)'}**`);
  L.push(`- Fichiers parcourus : ${run.scanned} · binaires/non-UTF8 ignorés : ${run.binarySkipped} · fichiers concernés : ${run.changedFiles.length}`);
  L.push(`- Lignes d'attribution supprimées : ${run.totalRemovedLines} · caractères invisibles traités : ${run.totalInvisible}`);
  if (run.invisibleTypes && run.invisibleTypes.size) {
    const sorted = [...run.invisibleTypes.entries()].sort((a, b) => b[1] - a[1]);
    L.push('- Types de caractères invisibles : ' + sorted.map(([k, v]) => `${k} x${v}`).join(', '));
  }
  L.push('');
  if (!run.changedFiles.length) {
    L.push('Aucune signature IA ni caractère invisible détecté.', '');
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
  if (run.vsFiles && run.vsFiles.length) {
    L.push('## Sélecteurs de variation détectés (conservés)', '');
    L.push('U+FE0F/U+FE0E servent au rendu des émojis dans les chaînes et commentaires ; ils sont intentionnels et laissés en place. Option `--strip-vs` pour les retirer malgré tout.', '');
    for (const v of run.vsFiles) L.push(`- \`${v.rel}\` : ${v.count}`);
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
    if (gitInfo.rewrote) L.push('- Historique réécrit (git filter-repo) : hashes changés, force-push requis.');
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
    dir: '.', apply: false, git: false, backup: true, invisible: true,
    watermarks: true, report: true, reportPath: null, exclude: [], ext: null,
    keepNbsp: false, stripVs: false, quiet: false, noProgress: false, help: false, version: false,
  };
  for (const t of argv) {
    if (t === '--apply') a.apply = true;
    else if (t === '--git') a.git = true;
    else if (t === '--no-backup') a.backup = false;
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
    else if (t === '--strip-vs') a.stripVs = true;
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
  --no-backup          pas de copies .bak en mode --apply
  --no-invisible       ignore les caractères invisibles
  --no-watermarks      ignore les lignes d'attribution IA
  --no-report          n'écrit pas le rapport Markdown
  --report=<chemin>    chemin du rapport (défaut : ai-clean-report.md)
  --exclude=a,b        dossiers exclus supplémentaires
  --ext=py,js          scan limité à ces extensions
  --keep-nbsp          conserve les espaces insécables même dans le code
  --strip-vs           retire aussi les sélecteurs de variation (émojis)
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

  const reportPath = path.resolve(args.reportPath || REPORT_NAME);
  const progress = makeProgress(args);
  const run = scanTree(root, args, reportPath, progress);

  let gitInfo = null;
  if (args.git) { gitInfo = {}; gitMode(root, args, gitInfo); }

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
  if (run.totalVs > 0) {
    P(`  Info : ${run.totalVs} sélecteur(s) de variation (rendu des émojis) dans ${run.vsFiles.length} fichier(s) — conservés (--strip-vs pour retirer)`);
  }
  for (const f of run.changedFiles) {
    P(`    - ${f.rel} : ${f.removedLines} ligne(s), ${f.invisibleCount} invisible(s)`);
  }
  if (!args.apply && (run.changedFiles.length || (gitInfo && gitInfo.commits && gitInfo.commits.length))) {
    P('  Dry-run : relance avec --apply pour écrire (des copies .bak sont créées).');
  }
  if (args.report) P(`  Rapport : ${reportPath}`);
  if (!args.quiet) {
    console.log('  Prévention : {"includeCoAuthoredBy": false} dans ~/.claude/settings.json (ou <projet>/.claude/settings.json)');
    console.log('  stoppe l\'ajout du trailer "Co-Authored-By: Claude" par Claude Code dès la source.');
  }
}

try {
  main();
} catch (e) {
  console.error('ai-clean : erreur : ' + (e && e.stack || e));
  process.exit(1);
}
