import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TABLES, verifyBackup } from './backup.mjs';
import { apiClient } from './api.mjs';
import { searchGrams } from '../src/publication.mjs';

const BOOTSTRAP_TABLES = new Set(['settings', 'github_gate', 'dispatch_gate']);
export const NON_BOOTSTRAP_TABLES = [
  ...TABLES.filter((table) => !BOOTSTRAP_TABLES.has(table)),
  'search_index',
  'assertions',
];

const TICKET_COUNT_TRIGGER =
  'CREATE TRIGGER IF NOT EXISTS ticket_count AFTER INSERT ON tickets BEGIN INSERT INTO counters VALUES(new.entry_key,1) ON CONFLICT(entry_key) DO UPDATE SET requests=requests+1; END;';
const KEEP_MAINTENANCE_SQL =
  "INSERT INTO settings(key,value) VALUES('maintenance','1') ON CONFLICT(key) DO UPDATE SET value='1';";
const RESTORE_INVARIANTS_SQL = `${KEEP_MAINTENANCE_SQL} INSERT OR IGNORE INTO github_gate(id) VALUES(1); INSERT OR IGNORE INTO dispatch_gate(id) VALUES(1); ${TICKET_COUNT_TRIGGER}`;

export function prepareImportSql(sql) {
  // Keep maintenance='1' in settings throughout import; OR IGNORE inserts
  // every other backed-up setting without colliding with or clearing it.
  return sql.replace(
    /^(\s*INSERT\s+)(?:OR\s+\w+\s+)?(INTO\s+(?:"settings"|`settings`|\[settings\]|settings\b))/gim,
    '$1OR IGNORE $2',
  );
}

function defaultCli(args, capture = false) {
  const r = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    maxBuffer: 64 * 1024 ** 2,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  if (r.status !== 0) throw new Error('Recovery failed; keep maintenance enabled');
  return r.stdout;
}

export async function restoreBackup(
  directory,
  {
    remote = false,
    url = process.env.CATALOG_API_URL,
    token = process.env.CATALOG_OPS_TOKEN,
    cli = defaultCli,
    fetchImpl,
  } = {},
) {
  const location = remote ? '--remote' : '--local';
  const manifest = await verifyBackup(directory);
  const query = (sql) =>
    JSON.parse(cli(['d1', 'execute', 'catalog', location, '--command', sql, '--json'], true)).flatMap(
      (r) => r.results ?? [],
    );

  // Restoration only targets a freshly migrated, otherwise empty database.
  const counts = NON_BOOTSTRAP_TABLES.map((table) => `(SELECT count(*) FROM ${table}) AS "${table}"`).join(', ');
  const row = query(`SELECT ${counts}`)[0] ?? {};
  const populated = NON_BOOTSTRAP_TABLES.filter((table) => Number(row[table]) > 0);
  if (populated.length) {
    throw new Error(`Restore requires an empty, freshly migrated target (non-empty: ${populated.join(', ')})`);
  }

  query(KEEP_MAINTENANCE_SQL);
  const recovery = apiClient({ url, token, ...(fetchImpl ? { fetchImpl } : {}) });
  for (const file of manifest.files.filter((f) => f.key)) {
    await recovery.json(`/admin/restore-object?key=${encodeURIComponent(file.key)}`, {
      method: 'PUT',
      bytes: await readFile(path.join(directory, file.file)),
      headers: { 'x-content-sha256': file.sha256 },
    });
  }

  const scratch = await mkdtemp(path.join(os.tmpdir(), 'covel-restore-'));
  let mutated = false;
  try {
    const importSql = prepareImportSql(await readFile(path.join(directory, 'database.sql'), 'utf8'));
    const importFile = path.join(scratch, 'database.sql');
    await writeFile(importFile, importSql);

    // Import immutable rows without re-running issuance triggers. Keep the
    // maintenance='1' row intact so the target never opens mid-restore.
    mutated = true;
    query(
      "DROP TRIGGER IF EXISTS ticket_count; DELETE FROM settings WHERE key<>'maintenance'; DELETE FROM github_gate; DELETE FROM dispatch_gate;",
    );
    cli(['d1', 'execute', 'catalog', location, '--file', importFile, '--yes']);
    query(
      `${RESTORE_INVARIANTS_SQL} UPDATE jobs SET lease_until=0,lease_hash=NULL WHERE state='running'; UPDATE github_gate SET lease_until=0,lease_hash=NULL;`,
    );
    mutated = false;

    // FTS is disposable; rebuild it from bounded pages, never from untrusted SQL.
    let after = 0;
    const reindexFile = path.join(scratch, 'reindex.sql');
    for (;;) {
      const rows = query(
        `SELECT rowid,kind,searchable FROM snapshot_entries WHERE rowid>${after} ORDER BY rowid LIMIT 100`,
      );
      if (!rows.length) break;
      const quote = (s) => "'" + s.replaceAll("'", "''") + "'";
      const sql = rows
        .map(
          (r) =>
            `INSERT INTO search_index(rowid,grams) VALUES(${r.rowid},${quote(`k${r.kind} ${searchGrams(r.searchable)}`)});`,
        )
        .join('\n');
      await writeFile(reindexFile, sql);
      cli(['d1', 'execute', 'catalog', location, '--file', reindexFile, '--yes']);
      after = rows.at(-1).rowid;
    }
  } finally {
    if (mutated) {
      try {
        query(RESTORE_INVARIANTS_SQL);
      } catch {
        // Keep the original recovery failure visible while leaving maintenance='1' in place.
      }
    }
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, flag] = process.argv.slice(2);
  if (!directory || (flag && flag !== '--remote')) {
    throw new Error('Usage: restore.mjs BACKUP_DIRECTORY [--remote]');
  }
  await restoreBackup(directory, { remote: flag === '--remote' });
  console.log(
    'Restored D1 ledger and R2 bytes; maintenance remains enabled. Verify policy, counters and private object integrity before reopening.',
  );
}
