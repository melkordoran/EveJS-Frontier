"use strict";

const fs = require("node:fs");

/**
 * Copy a SQLite database that may be open in WAL mode by a live server. The
 * better-sqlite3's online-backup API produces a consistent snapshot including
 * un-checkpointed WAL frames. There is deliberately no raw-copy fallback:
 * copying only the main file of a live WAL database can silently lose data.
 */
async function cloneSqliteDatabase(sourcePath, destinationPath) {
  if (fs.existsSync(destinationPath)) {
    throw new Error(
      `Refusing to replace an existing SQLite backup: ${destinationPath}`,
    );
  }

  let Database;
  try {
    Database = require("better-sqlite3");
  } catch (error) {
    throw new Error(
      "Cannot create a consistent SQLite snapshot because " +
        "server/node_modules/better-sqlite3 is unavailable. Run " +
        "`npm --prefix server ci` under the active Node version.",
      { cause: error },
    );
  }

  let sourceDatabase;
  try {
    sourceDatabase = new Database(sourcePath, {
      fileMustExist: true,
      readonly: true,
    });
    await sourceDatabase.backup(destinationPath);
  } catch (error) {
    throw new Error(
      `Failed to back up SQLite baseline ${sourcePath}: ${error.message}`,
      { cause: error },
    );
  } finally {
    if (sourceDatabase && sourceDatabase.open) {
      sourceDatabase.close();
    }
  }

  if (!fs.existsSync(destinationPath)) {
    throw new Error(
      `SQLite backup reported success without creating ${destinationPath}`,
    );
  }
  return true;
}

module.exports = { cloneSqliteDatabase };
