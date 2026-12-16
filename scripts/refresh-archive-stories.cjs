#!/usr/bin/env node
'use strict';

// No Nest application, Twitch, R2, config file, media process or network.
// Requires the compiled API; a read-only report is the default.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { runtime } = require('./check-archive-db.cjs');
const { ARCHIVE_SCHEMA } = require('../apps/api/dist/highlights/archive-database');
const { storyReport, refreshStoryIndex } = require('../apps/api/dist/highlights/archive-story-index');

async function main(args) {
  const [file, id, flag, expected] = args;
  if (
    !file ||
    !/^\d{1,20}$/.test(id) ||
    (args.length !== 2 && !(args.length === 4 && flag === '--apply' && /^[a-f0-9]{64}$/.test(expected)))
  ) {
    throw new Error('usage');
  }
  const target = path.resolve(file);
  const reportOnly = !flag;
  if (!fs.lstatSync(target).isFile() || fs.realpathSync.native(target) !== target)
    throw new Error('file');
  let guard, db;
  try {
    if (!reportOnly) {
      if (!runtime().walFixByVersion) throw new Error('runtime');
      const guardPath = target + '.guard';
      if (fs.existsSync(guardPath) && !fs.lstatSync(guardPath).isFile()) throw new Error('guard');
      guard = new DatabaseSync(guardPath, { allowExtension: false });
      guard.exec('BEGIN EXCLUSIVE');
    }
    db = new DatabaseSync(target, { readOnly: reportOnly, allowExtension: false });
    db.exec('PRAGMA busy_timeout=500; PRAGMA foreign_keys=ON;');
    if (db.prepare('PRAGMA user_version').get().user_version !== ARCHIVE_SCHEMA)
      throw new Error('version');
    if (reportOnly) db.exec('PRAGMA query_only=ON; BEGIN');
    const report = storyReport(db, id);
    if (!report) throw new Error('unavailable');
    if (!reportOnly && report.snapshot !== expected) throw new Error('changed');
    const result = reportOnly ? report : await refreshStoryIndex(db, path.dirname(target), id, expected);
    console.log(JSON.stringify({ applied: !reportOnly, ...result }));
  } finally {
    db?.close();
    guard?.close();
  }
}
main(process.argv.slice(2)).catch(() => {
  console.error(
    '要約の確認・更新ができません。DB の場所、配信の状態、ワーカーの実行中や別の更新がないかを確認してください。',
  );
  process.exitCode = 1;
});
