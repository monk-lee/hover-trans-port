use rusqlite::{params, Connection};

const MAX_IDLE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

pub(crate) struct CachePolicy {
    table: &'static str,
    source: &'static str,
    translation: &'static str,
    max_entries: i64,
    max_bytes: i64,
}

pub(crate) const TEXT: CachePolicy = CachePolicy {
    table: "translation_cache",
    source: "source_text",
    translation: "translated_text",
    max_entries: 5_000,
    max_bytes: 32 * 1024 * 1024,
};

pub(crate) const SUBTITLES: CachePolicy = CachePolicy {
    table: "subtitle_translation_cache",
    source: "source_cues_json",
    translation: "translated_cues_json",
    max_entries: 500,
    max_bytes: 128 * 1024 * 1024,
};

impl CachePolicy {
    pub(crate) fn expire(&self, db: &Connection, now: i64) -> rusqlite::Result<()> {
        db.execute(
            &format!("DELETE FROM {} WHERE last_used_at <= ?1", self.table),
            [now.saturating_sub(MAX_IDLE_MS)],
        )?;
        Ok(())
    }

    // Run inside the write transaction. octet_length uses SQLite column
    // metadata, so the helper need not deserialize all the cached captions.
    pub(crate) fn prune(&self, db: &Connection, now: i64) -> rusqlite::Result<()> {
        self.expire(db, now)?;
        let sql = format!(
            "DELETE FROM {table} WHERE rowid IN (
                SELECT id FROM (
                    SELECT rowid AS id, row_number() OVER recent AS position,
                        sum(octet_length({source}) + octet_length({translation}))
                            OVER recent AS bytes
                    FROM {table}
                    WINDOW recent AS (ORDER BY last_used_at DESC, rowid DESC)
                ) WHERE position > ?1 OR bytes > ?2
            )",
            table = self.table,
            source = self.source,
            translation = self.translation
        );
        db.execute(&sql, params![self.max_entries, self.max_bytes])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pruning_limits_rows_and_payload_bytes_in_recent_use_order() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE translation_cache (source_text TEXT, translated_text TEXT, last_used_at INTEGER);
             INSERT INTO translation_cache VALUES ('a','b',1), ('c','한',3), ('d','e',2);"
        ).unwrap();
        CachePolicy {
            max_entries: 2,
            ..TEXT
        }
        .prune(&db, 4)
        .unwrap();
        let count = || {
            db.query_row("SELECT count(*) FROM translation_cache", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(count(), 2);
        CachePolicy {
            max_bytes: 4,
            ..TEXT
        }
        .prune(&db, 4)
        .unwrap();
        assert_eq!(count(), 1);
        let newest: String = db
            .query_row("SELECT source_text FROM translation_cache", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(newest, "c");
        TEXT.expire(&db, MAX_IDLE_MS + 3).unwrap();
        assert_eq!(count(), 0);
    }
}
