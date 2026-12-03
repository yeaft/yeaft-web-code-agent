/**
 * seed-topup.js — keep the default-VP roster in sync with an EXISTING library.
 *
 * Problem: `seedDefaultVps` is first-run-only — once the library has any VP
 * in it, that function never runs again. When we expanded the default roster
 * beyond the original 12 (philosophy, psychology, strategy, history,
 * investing, business, writing, science, arts, Omni, and later additions),
 * existing installs would never see the
 * new VPs without either (a) the user manually deleting their library or
 * (b) a forced overwrite that would clobber their hand edits.
 *
 * This module runs on every agent start alongside `seedDefaultVps` and does
 * three safe stock-maintenance things:
 *
 *   1. **Top-up missing stock VPs**. If a vpId from `DEFAULT_VPS` is not
 *      on disk, `createVp()` it. This keeps product-owned defaults such as
 *      Omni and the expanded role roster visible in session/member pickers.
 *
 *   2. **Backfill missing stock frontmatter** (`area`, `nameZh`, `description`,
 *      `descriptionZh`, `roleZh`) on
 *      existing seeded VPs whose role.md predates those fields. The persona body
 *      is left BYTE-IDENTICAL for these metadata backfills. If the user has
 *      authored their own value, we keep theirs.
 *
 *   3. **Migrate exact historical stock bodies to canonical localized bodies**.
 *      This is intentionally a write-time migration, not a prompt-rendering
 *      fallback: once top-up sees an old shipped Omni/Linus/etc. body, role.md is
 *      rewritten to the current `<!-- lang:en -->` / `<!-- lang:zh -->` stock
 *      persona. User-edited bodies are not touched.
 *
 * Hard rules:
 *   - **Never** overwrite a user-edited VP. A persona body is only rewritten when
 *     it exactly matches a historical body shipped by us.
 *   - **Keep stock defaults canonical and available.** If a shipped stock VP is
 *     missing, recreate it. If it exists with an old exact stock body, rewrite
 *     that body to the current canonical localized body. The session/member
 *     picker depends on these product-owned defaults being present and current.
 *   - Best-effort: any failure is logged, never thrown.
 *
 * Pre-ledger deletion caveat: on the very first top-up against an existing
 * library (no `.seeded-versions.json` yet), we cannot distinguish "user
 * deleted VP X before the expansion landed" from "X was never seeded." The
 * bootstrap records only on-disk ids as `legacy`; an id the user had deleted
 * BEFORE this code shipped looks identical to a brand-new default and will
 * be recreated once. Stock defaults remain authoritative product entries and
 * may be recreated later if missing; existing files are still never overwritten.
 *
 * Sidecar file: `<libDir>/.seeded-versions.json`
 *
 *   {
 *     "version": 1,
 *     "seeded": {
 *       "steve": "legacy",         // pre-existing on first top-up
 *       "kongzi": "<personaHash8>" // created by us, with hash
 *     }
 *   }
 *
 * The hash tracks the canonical stock persona currently written by top-up. Exact
 * historical stock bodies are auto-migrated to this canonical localized body;
 * user-edited bodies are deliberately left alone.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createVp, VpCrudError } from './vp-crud.js';
import { DEFAULT_VP_LIB_DIR, parseRoleMd, personaHash } from './vp-store.js';
import { DEFAULT_VPS } from './seed-defaults.js';
import { STOCK_VP_IDS } from './stock-ids.js';

const SEEDED_VERSIONS_FILE = '.seeded-versions.json';
const SEEDED_VERSIONS_VERSION = 1;

// Full bilingual bodies written by 0f566fa, v1.0.712, v1.0.713, v1.0.716 and
// v1.0.719 (unchanged through v1.0.724), keyed by owner. The ledger's short
// hash is bookkeeping, never proof of body ownership.
const SHIPPED_BODY_SHA256 = {
  omni: [
    'c8f2aa99d45e962ed991282e42dcb805fb274a8071379fb03cee63e163934974',
    '6d897d95aaee343a20f212ce9ce08a7149746278cf3b7d0bc6aa32b5f9756ffc',
    'c4d2b8cfa0527407dcefd9e73ef64f737e6f7587bc68a7e1947161ac02953cca',
    'bda02e0c5b33c3bdfe146776ba1a8b4776ba0ebdf6f1c177a657a3f7013df61a',
    '60b5526e1f24856b29b326f50da3225d6fba1f9039818dfb5b6288191848921d',
  ],
  'software-omni': [
    '045a7edce52fef5807985357a516c72c663b5bd54b6aa2cde20877a25f272009',
    '1bb6d5fc99a0f90e75862c91b3825776996991cfbd0bf04032d9b6a7964c97f7',
    'b7b78dfe93e369aaa22d5d4b94ff2bb7c6bfc98435e67484715c46cb7c3954fe',
    '56f9f39b996da872badddd9ef894833b6384e77012de8283225633f686c82140',
    '9bb55cbcb1aa5935ad3f3945c56081ab79c3abe81d0edf75af46ccdd7e67a07c',
    '9ae715a6e2ae8d295ba597f8b2e307b5d9611850fab79f76c3c9c04337b29aa3',
  ],
  'writing-omni': [
    '43123b36a997b424eb13d09b853316712ada934ee1294abf86ad1cd5a927f7fd',
    '10b330a2ac25692888b9a2c60f86e8d7146271935418093485a4a2cfd0652a54',
    '7a772292789cac99d75f0724538071dbc99a49339bd607070c43100b81e5a72d',
    'bd586758f99e9fa208100e05ff7345f88b8999134ede0a4b8ac2f7329e36c3a0',
    '6ef7049755e40ea5879775f3a37336ebbf8fe60860aa71b2bad6e9f79877a47d',
  ],
  'short-video-omni': [
    'ae8f66c18508d46468eb64354fcfc958cb0dc1166038a450df726fb93357a42b',
    'c5670e3b6d974b3a22c8ecc81c9ffb4c804f1ce30c15c7f6b3d23e4eb6a65994',
    '652252538ee2451d54d3f5597724e128a13f455f4cdb0baf8a138afd0892a570',
    '8a6137ec5b0ad3b3201bce152d1193ac1e947029195f7139aca475dac891bfe8',
    '9160f959a40f08d4fb60e19d307acb6fcc64e88b1d4fac183699e82243536ca0',
  ],
  'quant-omni': [
    '98ce6f52ae22e76d61acb99704419dd0f41859923c4144bd227c10318ce589fb',
    '1b60fb391631c8e55653a0d0557192ff3dcb04dc7124ee50562c865b3d8a0ade',
    '1824219160ef85f3be17d793973dce17cf8513239559d76717c8b07617b63fdd',
    'd1e94d3b3652984ecd4435b3bcc5708be7aad32d79b8cd2166421fed56f62ced',
    '3e106b91d9f8cd773a4c8ad2cfbf1dcb5af170fc66c8bae662e2827590728813',
  ],
};

/**
 * Read the seed-versions sidecar. Returns `{ seeded: {} }` on any failure.
 *
 * @param {string} libDir
 * @returns {{ version: number, seeded: Record<string,string> }}
 */
export function readSeedVersions(libDir) {
  const path = join(libDir, SEEDED_VERSIONS_FILE);
  if (!existsSync(path)) return { version: SEEDED_VERSIONS_VERSION, seeded: {} };
  try {
    const raw = readFileSync(path, 'utf-8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && obj.seeded && typeof obj.seeded === 'object') {
      return { version: SEEDED_VERSIONS_VERSION, seeded: { ...obj.seeded } };
    }
  } catch { /* fall through */ }
  return { version: SEEDED_VERSIONS_VERSION, seeded: {} };
}

/**
 * Write the seed-versions sidecar atomically (write-then-rename) so a crash
 * mid-write can never replace a healthy ledger with a partial one. Best-effort
 * — failures log a warning and do not throw.
 *
 * @param {string} libDir
 * @param {{seeded: Record<string,string>}} data
 */
export function writeSeedVersions(libDir, data) {
  const path = join(libDir, SEEDED_VERSIONS_FILE);
  const tmpPath = path + '.tmp';
  try {
    mkdirSync(libDir, { recursive: true });
    writeFileSync(
      tmpPath,
      JSON.stringify({ version: SEEDED_VERSIONS_VERSION, seeded: data.seeded }, null, 2),
      'utf-8',
    );
    renameSync(tmpPath, path);
  } catch (err) {
    console.warn(`[vp-topup] failed to write ${SEEDED_VERSIONS_FILE}: ${err?.message || err}`);
  }
}

/**
 * Is `<libDir>/<vpId>/role.md` present?
 */
function vpExistsOnDisk(libDir, vpId) {
  try {
    const st = statSync(join(libDir, vpId, 'role.md'));
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * List vpIds currently on disk (have role.md). Used to bootstrap the seed-
 * versions sidecar on first top-up: anything present is recorded as `legacy`
 * so we never try to "create" it again, AND we never assume the user wants
 * us to delete it.
 *
 * @param {string} libDir
 * @returns {string[]}
 */
function listExistingVpIds(libDir) {
  if (!existsSync(libDir)) return [];
  let entries;
  try {
    entries = readdirSync(libDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.')) continue;
    if (vpExistsOnDisk(libDir, e.name)) out.push(e.name);
  }
  return out;
}

/**
 * Splice a single `<key>: <value>` line into an existing role.md's YAML
 * frontmatter, immediately after the `role:` line if one is present (else
 * before the closing `---`). All other bytes are preserved.
 *
 * Returns `null` if the file already has the key, has no frontmatter, or
 * any other parse anomaly — caller treats null as "don't touch this file."
 *
 * @param {string} source
 * @param {string} key   YAML key to insert (e.g. 'area', 'nameZh')
 * @param {string} value Scalar value (will be YAML-escaped only if it
 *                       contains characters that need quoting)
 * @returns {string|null}
 */
function insertFrontmatterLine(source, key, value) {
  const valTrim = String(value || '').trim();
  if (!valTrim) return null;
  const fmMatch = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)/);
  if (!fmMatch || !simpleFrontmatterFields(source)) return null;
  const [full, open, yaml, close] = fmMatch;
  // Anchored at start-of-line so `nameZh` is never mistaken for `name`.
  const keyPattern = new RegExp(`^${key}:\\s*`, 'm');
  if (keyPattern.test(yaml)) return null; // user already set this key
  const nl = yaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = yaml.split(/\r?\n/);
  const roleIdx = lines.findIndex(l => /^role:\s*/.test(l));
  // Quote the value when it contains characters YAML treats specially or
  // non-ASCII bytes. Single quotes keep backslashes and double quotes literal;
  // doubled apostrophes are reversed by vp-store's scalar parser.
  const needsQuote = /[:#"'\\\n]/.test(valTrim) || /[^\x20-\x7e]/.test(valTrim);
  const yamlVal = needsQuote
    ? `'${valTrim.replace(/'/g, "''")}'`
    : valTrim;
  const newLine = `${key}: ${yamlVal}`;
  if (roleIdx >= 0) {
    lines.splice(roleIdx + 1, 0, newLine);
  } else {
    lines.push(newLine);
  }
  const newYaml = lines.join(nl);
  const rest = source.slice(full.length);
  return open + newYaml + close + rest;
}

/**
 * Backward-compatible wrapper kept for tests that pin the `area` shape.
 * Equivalent to `insertFrontmatterLine(source, 'area', bucket)`.
 *
 * @param {string} source
 * @param {string} bucket
 * @returns {string|null}
 */
export function insertAreaLine(source, bucket) {
  return insertFrontmatterLine(source, 'area', bucket);
}

/**
 * v0.1.768 — backfill `nameZh:` into a role.md frontmatter that predates
 * the bilingual seed. Same byte-preserving semantics as insertAreaLine.
 *
 * @param {string} source
 * @param {string} nameZh
 * @returns {string|null}
 */
export function insertNameZhLine(source, nameZh) {
  return insertFrontmatterLine(source, 'nameZh', nameZh);
}

/** Backfill `description:` into role.md frontmatter. */
export function insertDescriptionLine(source, description) {
  return insertFrontmatterLine(source, 'description', description);
}

/** Backfill `descriptionZh:` into role.md frontmatter. */
export function insertDescriptionZhLine(source, descriptionZh) {
  return insertFrontmatterLine(source, 'descriptionZh', descriptionZh);
}

/**
 * Backfill `roleZh:` into role.md frontmatter.
 *
 * @param {string} source
 * @param {string} roleZh
 * @returns {string|null}
 */
export function insertRoleZhLine(source, roleZh) {
  return insertFrontmatterLine(source, 'roleZh', roleZh);
}

function roleBodyOf(source) {
  const match = String(source || '').match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
  return match ? match[1] : '';
}

function replaceRoleBody(source, body) {
  const match = String(source || '').match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/);
  if (!match) return null;
  return `${match[1]}${String(body || '').trim()}\n`;
}

/**
 * Recognize only the flat, single-line scalar / bullet-list grammar written by
 * buildRoleMd. The runtime reader is intentionally permissive, so its parsed
 * values alone cannot prove ownership (a key may be inside a multiline quote).
 * Unknown structures or ambiguous keys make automatic migration ineligible.
 */
function simpleFrontmatterFields(source) {
  const match = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!match) return null;
  // User-owned behavioral metadata blocks every automatic write, including
  // missing-field insertion. Do not combine a new stock shell with that prompt.
  if (/(?:^|[{},])[ \t]*['"]?[\w.-]*(?:prompt|instruction)[\w.-]*['"]?[ \t]*:/im.test(match[2])) return null;
  const lines = match[2].split(/\r?\n/);
  const fields = new Map();
  let current = null;
  const singleLineScalar = raw => {
    const value = raw.trim();
    if (value.startsWith("'")) return /^'(?:[^']|'')*'$/.test(value);
    if (value.startsWith('"')) return /^"(?:[^"\\]|\\.)*"$/.test(value);
    // Flow collections, tags, anchors, blocks and inline comments are outside
    // this narrow migration grammar. Do not guess at their parsed meaning.
    return !/^[\[\]{}|>!&*#]/.test(value)
      && !/(?:^[-?:](?:\s|$)|:(?:\s|$)|[ \t]#)/.test(value);
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || /^\s*#/.test(line)) {
      if (current?.list) current.canonicalList = false;
      continue;
    }
    const keyValue = line.match(/^([\w-]+):[ \t]*(.*)$/);
    if (keyValue) {
      if (fields.has(keyValue[1])) return null;
      current = { start: index, end: index + 1, list: !keyValue[2].trim(), canonicalList: true };
      if (!current.list && !singleLineScalar(keyValue[2])) return null;
      fields.set(keyValue[1], current);
      continue;
    }
    const bullet = line.match(/^[ \t]+-[ \t]+(.+)$/);
    if (!bullet || !current?.list || !singleLineScalar(bullet[1])) return null;
    current.end = index + 1;
  }
  // These stock metadata fields are scalars. A list under `role:` must never
  // be split by the legacy insertion path that adds a line after that key.
  for (const key of ['id', 'name', 'nameZh', 'role', 'roleZh', 'description', 'descriptionZh', 'area', 'modelHint']) {
    if (fields.get(key)?.list) return null;
  }
  return { match, lines, fields };
}

export function backfillLocalizedPersonaBody(source, vp) {
  const frontmatter = simpleFrontmatterFields(source);
  if (!frontmatter) return null;
  const rawBody = roleBodyOf(source);
  const body = rawBody.trim();
  const nextBody = typeof vp.persona === 'string' ? vp.persona.trim() : '';
  if (!body || !nextBody || body === nextBody) return null;

  // buildRoleMd adds a separator blank line; replaceRoleBody does not. Both
  // writers terminate the body with one newline. Ignore only that framing,
  // not whitespace the user may have added to their prompt.
  const digests = SHIPPED_BODY_SHA256[vp.vpId];
  if (Array.isArray(digests) && (rawBody === `\n${body}\n` || rawBody === `${body}\n`)
      && digests.includes(createHash('sha256').update(body).digest('hex'))) {
    // These generations changed only the persona, not stock metadata.
    return source.slice(0, -(body.length + 1)) + nextBody + '\n';
  }

  const acceptedOldBodies = [
    vp.legacyPersonaEn,
    vp.legacyPersona,
    // Scenario assistants declare a complete history. Their new English-only
    // text is not a shipped historical body and may be a deliberate user edit.
    ...(Array.isArray(vp.legacyPersonas) ? vp.legacyPersonas : [vp.personaEn]),
  ]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim());

  if (!acceptedOldBodies.includes(body)) return null;
  return replaceRoleBody(upgradeStockMetadata(source, vp, frontmatter), nextBody);
}

/** Upgrade only complete, unambiguous fields equal to explicit stock history. */
function upgradeStockMetadata(source, vp, { match, lines, fields }) {
  if (!vp.legacyMetadata) return source;
  const history = Array.isArray(vp.legacyMetadata) ? vp.legacyMetadata : [vp.legacyMetadata];
  const { meta } = parseRoleMd(source);
  const values = {
    name: vp.displayName,
    nameZh: vp.displayNameZh,
    role: vp.role,
    roleZh: vp.roleZh,
    description: vp.description,
    descriptionZh: vp.descriptionZh,
    aliases: vp.aliases,
  };
  const quote = value => `'${value.replace(/'/g, "''")}'`;
  const edits = [];
  for (const [key, value] of Object.entries(values)) {
    const field = fields.get(key);
    if (!field || !value || (field.list && !field.canonicalList)) continue;
    const known = history.some(old => Object.prototype.hasOwnProperty.call(old, key)
      && (Array.isArray(meta[key])
        ? Array.isArray(old[key]) && JSON.stringify(meta[key]) === JSON.stringify(old[key])
        : meta[key] === old[key]));
    if (!known) continue;
    edits.push({ ...field, replacement: Array.isArray(value)
      ? [`${key}:`, ...value.map(alias => `  - ${quote(alias)}`)]
      : [`${key}: ${quote(value)}`] });
  }
  // Replace only proven field spans, not the whole YAML: unknown fields and
  // even mixed line endings outside those spans stay byte-identical.
  const starts = [0, ...[...match[2].matchAll(/\n/g)].map(line => line.index + 1)];
  const nl = match[1].endsWith('\r\n') ? '\r\n' : '\n';
  let yaml = match[2];
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    const end = starts[edit.end - 1] + lines[edit.end - 1].length;
    yaml = yaml.slice(0, starts[edit.start]) + edit.replacement.join(nl) + yaml.slice(end);
  }
  return match[1] + yaml + match[3] + source.slice(match[0].length);
}

/**
 * Top-up the default VPs into an existing `libDir`.
 *
 * @param {string} [libDir=DEFAULT_VP_LIB_DIR]
 * @returns {{
 *   added: string[],
 *   areaBackfilled: string[],
 *   nameZhBackfilled: string[],
 *   descriptionBackfilled: string[],
 *   descriptionZhBackfilled: string[],
 *   roleZhBackfilled: string[],
 *   personaBackfilled: string[],
 *   respectedDeletes: string[],
 *   skippedExisting: string[],
 *   errors: Array<{vpId:string, code:string, message:string}>,
 * }}
 */
export function topUpDefaultVps(libDir = DEFAULT_VP_LIB_DIR) {
  const added = [];
  const areaBackfilled = [];
  const nameZhBackfilled = [];
  const descriptionBackfilled = [];
  const descriptionZhBackfilled = [];
  const roleZhBackfilled = [];
  const personaBackfilled = [];
  const respectedDeletes = [];
  const skippedExisting = [];
  /** @type {Array<{vpId:string,code:string,message:string}>} */
  const errors = [];

  // libDir might not exist if `seedDefaultVps` is about to create it. In
  // that case there's nothing to top up — seedDefaultVps will populate
  // everything. We still return cleanly.
  if (!existsSync(libDir)) {
    return { added, areaBackfilled, nameZhBackfilled, descriptionBackfilled, descriptionZhBackfilled, roleZhBackfilled, personaBackfilled, respectedDeletes, skippedExisting, errors };
  }

  let versions = readSeedVersions(libDir);
  const versionsFilePresent = existsSync(join(libDir, SEEDED_VERSIONS_FILE));

  // Bootstrap: if the versions file is missing but the library is populated,
  // assume every disk VP was seeded by an older agent build and record them
  // as `legacy`. This is the critical step that prevents us from treating a
  // pre-expansion install as "user deleted everything and only kept 12."
  if (!versionsFilePresent) {
    for (const existingId of listExistingVpIds(libDir)) {
      if (!versions.seeded[existingId]) versions.seeded[existingId] = 'legacy';
    }
  }

  for (const vp of DEFAULT_VPS) {
    const vpId = vp.vpId;
    const onDisk = vpExistsOnDisk(libDir, vpId);
    const inLedger = Object.prototype.hasOwnProperty.call(versions.seeded, vpId);

    if (onDisk) {
      // Already there — preserve user-authored content, but keep shipped stock
      // defaults canonical. Metadata backfills only add missing frontmatter;
      // persona migration only rewrites exact historical stock bodies.
      skippedExisting.push(vpId);
      let currentSrc = null;
      const rolePath = join(libDir, vpId, 'role.md');
      const readRole = () => {
        if (currentSrc == null) {
          try { currentSrc = readFileSync(rolePath, 'utf-8'); } catch { currentSrc = null; }
        }
        return currentSrc;
      };
      if (vp.area) {
        try {
          const src = readRole();
          if (src != null) {
            const patched = insertAreaLine(src, vp.area);
            if (patched != null && patched !== src) {
              writeFileSync(rolePath, patched, 'utf-8');
              currentSrc = patched;
              areaBackfilled.push(vpId);
            }
          }
        } catch (err) {
          errors.push({
            vpId,
            code: 'area_backfill_failed',
            message: String(err?.message || err),
          });
        }
      }
      // v0.1.768 — bilingual top-up. Existing VPs created from a
      // pre-bilingual seed lack `nameZh:` in their role.md, which means
      // serializeVpForWire ships `displayNameZh: ''` and the web
      // `vpLabel` falls through to English even under zh locale. Splice
      // the canonical Chinese display name into frontmatter without
      // touching anything else — the user's persona body stays
      // byte-identical.
      if (vp.displayNameZh) {
        try {
          const src = readRole();
          if (src != null) {
            const patched = insertNameZhLine(src, vp.displayNameZh);
            if (patched != null && patched !== src) {
              writeFileSync(rolePath, patched, 'utf-8');
              currentSrc = patched;
              nameZhBackfilled.push(vpId);
            }
          }
        } catch (err) {
          errors.push({
            vpId,
            code: 'name_zh_backfill_failed',
            message: String(err?.message || err),
          });
        }
      }
      if (vp.description) {
        try {
          const src = readRole();
          if (src != null) {
            const patched = insertDescriptionLine(src, vp.description);
            if (patched != null && patched !== src) {
              writeFileSync(rolePath, patched, 'utf-8');
              currentSrc = patched;
              descriptionBackfilled.push(vpId);
            }
          }
        } catch (err) {
          errors.push({
            vpId,
            code: 'description_backfill_failed',
            message: String(err?.message || err),
          });
        }
      }
      if (vp.descriptionZh) {
        try {
          const src = readRole();
          if (src != null) {
            const patched = insertDescriptionZhLine(src, vp.descriptionZh);
            if (patched != null && patched !== src) {
              writeFileSync(rolePath, patched, 'utf-8');
              currentSrc = patched;
              descriptionZhBackfilled.push(vpId);
            }
          }
        } catch (err) {
          errors.push({
            vpId,
            code: 'description_zh_backfill_failed',
            message: String(err?.message || err),
          });
        }
      }
      if (vp.roleZh) {
        try {
          const src = readRole();
          if (src != null) {
            const patched = insertRoleZhLine(src, vp.roleZh);
            if (patched != null && patched !== src) {
              writeFileSync(rolePath, patched, 'utf-8');
              currentSrc = patched;
              roleZhBackfilled.push(vpId);
            }
          }
        } catch (err) {
          errors.push({
            vpId,
            code: 'role_zh_backfill_failed',
            message: String(err?.message || err),
          });
        }
      }
      // v0.1.967 — stock VP soul localization. Existing first-run stock VPs
      // have an English-only body. Replace only the exact old stock body;
      // any user-edited body is respected byte-for-byte.
      if (vp.personaZh && vp.personaEn) {
        try {
          const src = readRole();
          if (src != null) {
            const patched = backfillLocalizedPersonaBody(src, vp);
            if (patched != null && patched !== src) {
              writeFileSync(rolePath, patched, 'utf-8');
              currentSrc = patched;
              versions.seeded[vpId] = personaHash(vp.persona);
              personaBackfilled.push(vpId);
            }
          }
        } catch (err) {
          errors.push({
            vpId,
            code: 'persona_localization_backfill_failed',
            message: String(err?.message || err),
          });
        }
      }
      // Make sure the ledger records it (e.g. user-authored VP whose id
      // collides with a default — we still want to skip future creates).
      if (!inLedger) versions.seeded[vpId] = 'legacy';
      continue;
    }

    if (inLedger && !STOCK_VP_IDS.has(vpId)) {
      // We seeded this custom/default VP before, user has since deleted it — respect that.
      // Stock/default personas are product-owned roster entries and must remain
      // available in session creation/member pickers after migrations. Recreate
      // them below without overwriting anything that exists on disk.
      respectedDeletes.push(vpId);
      continue;
    }

    // Missing on disk and never seeded — or a missing stock VP that must remain available.

    try {
      createVp(vp, { libDir });
      versions.seeded[vpId] = personaHash(vp.persona);
      added.push(vpId);
    } catch (err) {
      if (err instanceof VpCrudError && err.code === 'duplicate') {
        // Race with another seeder — treat as already present.
        versions.seeded[vpId] = 'legacy';
        skippedExisting.push(vpId);
        continue;
      }
      errors.push({
        vpId,
        code: err instanceof VpCrudError ? err.code : 'write_failed',
        message: String(err?.message || err),
      });
    }
  }

  writeSeedVersions(libDir, versions);
  return { added, areaBackfilled, nameZhBackfilled, descriptionBackfilled, descriptionZhBackfilled, roleZhBackfilled, personaBackfilled, respectedDeletes, skippedExisting, errors };
}
