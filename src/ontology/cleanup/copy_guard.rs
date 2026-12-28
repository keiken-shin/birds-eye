//! Asks one question before a copy is removed: does another one stay?
//!
//! A "no" is not final. It is shown to the person, and they may still say yes.

use crate::native::api::same_bytes;
use rusqlite::Connection;
use std::collections::HashMap;
use std::path::Path;

/// The other known copies of each path. Read before anything is removed, because
/// a removal takes its file out of the group.
pub fn other_copies(conn: &Connection, paths: &[String]) -> rusqlite::Result<HashMap<String, Vec<String>>> {
    let mut statement = conn.prepare(
        "SELECT other.path
         FROM files me
         JOIN duplicate_group_files mine ON mine.file_id = me.id
         JOIN duplicate_group_files theirs ON theirs.group_id = mine.group_id AND theirs.file_id <> me.id
         JOIN files other ON other.id = theirs.file_id
         WHERE me.path = ?1 AND me.deleted_at IS NULL AND other.deleted_at IS NULL",
    )?;
    paths
        .iter()
        .map(|path| Ok((path.clone(), statement.query_map([path], |row| row.get(0))?.collect::<Result<_, _>>()?)))
        .collect()
}

/// Why `path` should stay for now, or `None` when an equal copy is still on the
/// disk. `gone` is what this batch already removed; a folder counts for all in it.
///
/// ponytail: reads both files in full, with no progress. A 20 GB pair is 40 GB.
pub fn refusal(path: &str, others: &[String], gone: &[String]) -> Option<String> {
    // Never listed as a copy, so an ordinary file.
    if others.is_empty() {
        return None;
    }
    let mut left = others
        .iter()
        .map(Path::new)
        .filter(|other| !gone.iter().any(|gone| other.starts_with(gone)) && other.exists())
        .peekable();
    if left.peek().is_none() {
        return Some("it is the last copy".to_owned());
    }
    let mut unread = None;
    for other in left {
        match same_bytes(Path::new(path), other) {
            Ok(true) => return None,
            Ok(false) => {}
            Err(error) => unread = Some(error),
        }
    }
    Some(match unread {
        Some(error) => format!("it could not be compared with its copies ({error})"),
        None => "it is not the same as its copies after all".to_owned(),
    })
}
