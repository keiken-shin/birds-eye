//! "May this path be removed at all?"
//!
//! Every other check in this module asks whether a file is a good candidate.
//! This one does not care how good the reason is. It is the last question
//! before the recycle-bin call, and it exists because the screen can be wrong:
//! a scan of one small folder once put `C:\Users` on the clean-up list.
//!
//! Two rules:
//!
//! - nothing outside the scanned folder, and never the scanned folder itself
//! - never a system folder, a user's home, or any folder that contains one
//!
//! Paths are compared after `canonicalize`, on the *parent* of the target. That
//! settles `..`, letter case, short names and a junction part-way along the
//! path, while leaving a link at the end of the path as the link itself, which
//! is what the recycle bin would remove.
//!
//! It fails closed. A path that cannot be resolved is refused.

use rusqlite::Connection;
use std::path::{Component, Path, PathBuf};

const OUTSIDE_SCAN: &str = "this is not inside the folder you scanned, so it was left alone";
const PROTECTED: &str = "this is a system or home folder, so it was left alone";

/// `Some(reason)` when `path` must not be removed on behalf of this index.
pub fn refusal(conn: &Connection, path: &Path) -> Option<String> {
    let target = match resolve(path) {
        Ok(target) => target,
        Err(reason) => return Some(reason),
    };
    let inside_a_scan = scan_roots(conn)
        .iter()
        .filter_map(|root| root.canonicalize().ok())
        .any(|root| target != root && target.starts_with(&root));
    if !inside_a_scan {
        return Some(OUTSIDE_SCAN.to_owned());
    }
    protected_refusal(&target)
}

/// The half of the rule that needs no index. `SystemTrasher` asks this for
/// every file it is handed, whoever is calling.
pub fn system_refusal(path: &Path) -> Option<String> {
    match resolve(path) {
        Ok(target) => protected_refusal(&target),
        Err(reason) => Some(reason),
    }
}

/// True when `folder` sits above every scanned folder. Such a folder is in the
/// index only so the tree has a trunk; the scan never looked at the rest of it.
pub fn is_above_scan(folder: &str, roots: &[PathBuf]) -> bool {
    let folder = comparable(folder);
    !roots.is_empty()
        && roots
            .iter()
            .all(|root| comparable(&root.to_string_lossy()).starts_with(&format!("{folder}/")))
}

/// Every folder this index was built from.
pub fn scan_roots(conn: &Connection) -> Vec<PathBuf> {
    let read = || -> rusqlite::Result<Vec<PathBuf>> {
        conn.prepare("SELECT DISTINCT root_path FROM scan_sessions")?
            .query_map([], |row| row.get::<_, String>(0).map(PathBuf::from))?
            .collect()
    };
    read().unwrap_or_default()
}

fn comparable(path: &str) -> String {
    let path = path.replace('\\', "/");
    let path = path.trim_end_matches('/');
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

/// The real location of `path`, without following a link at its very end.
fn resolve(path: &Path) -> Result<PathBuf, String> {
    let is_plain = path.is_absolute()
        && !path
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir));
    let (Some(parent), Some(name), true) = (path.parent(), path.file_name(), is_plain) else {
        return Err(PROTECTED.to_owned());
    };
    let parent = parent
        .canonicalize()
        .map_err(|_| "this file is no longer there".to_owned())?;
    // An ordinary target is resolved too, so its letter case matches the disk.
    // A link is kept as itself.
    let target = parent.join(name);
    match target.symlink_metadata() {
        Ok(meta) if meta.is_symlink() => Ok(target),
        Ok(_) => target.canonicalize().map_err(|e| e.to_string()),
        Err(_) => Err("this file is no longer there".to_owned()),
    }
}

fn protected_refusal(target: &Path) -> Option<String> {
    let owned_by_system = whole_trees().iter().any(|tree| target.starts_with(tree));
    let holds_a_landmark = landmarks().iter().any(|place| place.starts_with(target));
    (owned_by_system || holds_a_landmark).then(|| PROTECTED.to_owned())
}

/// Protected with everything inside them.
fn whole_trees() -> Vec<PathBuf> {
    let mut trees: Vec<PathBuf> = std::env::var_os("SystemRoot").map(PathBuf::from).into_iter().collect();
    if cfg!(unix) {
        trees.extend(["/bin", "/boot", "/dev", "/etc", "/lib", "/proc", "/sbin", "/sys", "/usr"].map(PathBuf::from));
    }
    canonical(trees)
}

/// Protected themselves, along with any folder that contains them. Files inside
/// them are ordinary files, and may be cleaned.
fn landmarks() -> Vec<PathBuf> {
    let mut places: Vec<PathBuf> = [
        "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "PUBLIC", "USERPROFILE", "HOME",
        "APPDATA", "LOCALAPPDATA",
    ]
    .iter()
    .filter_map(std::env::var_os)
    .map(PathBuf::from)
    .collect();
    for home in ["USERPROFILE", "HOME"].iter().filter_map(std::env::var_os) {
        places.extend(
            ["Desktop", "Documents", "Downloads", "Music", "Pictures", "Videos"]
                .map(|name| Path::new(&home).join(name)),
        );
    }
    canonical(places)
}

fn canonical(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    paths.into_iter().filter_map(|path| path.canonicalize().ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// `<target>/guard-tests/<name>/{scan/{keep.txt,sub/},outside.txt}`, plus an
    /// index that says `scan` is what was scanned.
    fn fixture(name: &str) -> (PathBuf, Connection) {
        let base = std::env::current_dir().unwrap().join("target/guard-tests").join(name);
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("scan/sub")).unwrap();
        fs::write(base.join("scan/keep.txt"), "x").unwrap();
        fs::write(base.join("outside.txt"), "x").unwrap();
        let conn = index_of(&base.join("scan"));
        (base, conn)
    }

    fn index_of(root: &Path) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        for (_, sql) in crate::index::schema::ALL_MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute(
            "INSERT INTO scan_sessions (root_path, started_at, status) VALUES (?1, 0, 'finished')",
            [root.to_string_lossy()],
        )
        .unwrap();
        conn
    }

    #[test]
    fn a_file_or_folder_inside_the_scan_is_cleared() {
        let (base, conn) = fixture("inside");
        assert_eq!(refusal(&conn, &base.join("scan/keep.txt")), None);
        assert_eq!(refusal(&conn, &base.join("scan/sub")), None);
    }

    #[test]
    fn the_scanned_folder_and_everything_above_it_are_refused() {
        let (base, conn) = fixture("above");
        let mut folder = Some(base.join("scan"));
        while let Some(path) = folder {
            assert!(refusal(&conn, &path).is_some(), "must refuse {}", path.display());
            folder = path.parent().map(Path::to_path_buf);
        }
    }

    #[test]
    fn a_neighbour_is_refused_even_through_dot_dot() {
        let (base, conn) = fixture("neighbour");
        assert!(refusal(&conn, &base.join("outside.txt")).is_some());
        assert!(refusal(&conn, &base.join("scan").join("..").join("outside.txt")).is_some());
    }

    #[test]
    fn an_index_with_no_scan_clears_nothing() {
        let (base, conn) = fixture("no-scan");
        conn.execute("DELETE FROM scan_sessions", []).unwrap();
        assert!(refusal(&conn, &base.join("scan/keep.txt")).is_some());
    }

    /// The scan covers the whole drive, so only the second rule can help here.
    #[test]
    fn a_whole_drive_scan_still_cannot_remove_home_or_the_system() {
        let home = PathBuf::from(
            std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).unwrap(),
        );
        let drive = home.ancestors().last().unwrap();
        let conn = index_of(drive);
        assert!(refusal(&conn, &home).is_some());
        assert!(refusal(&conn, home.parent().unwrap()).is_some());
        if let Some(windows) = std::env::var_os("SystemRoot").map(PathBuf::from) {
            assert!(system_refusal(&windows).is_some());
            assert!(system_refusal(&windows.join("System32")).is_some());
        }
    }

    #[cfg(windows)]
    #[test]
    fn letter_case_does_not_get_around_the_rule() {
        let (base, conn) = fixture("case");
        let shouted = PathBuf::from(base.join("scan").to_string_lossy().to_uppercase());
        assert!(refusal(&conn, &shouted).is_some());
        assert_eq!(refusal(&conn, &shouted.join("KEEP.TXT")), None);
    }

    #[test]
    fn a_folder_above_the_scan_is_recognised() {
        let roots = [PathBuf::from("C:\\Users\\me\\test")];
        assert!(is_above_scan("C:\\Users", &roots));
        assert!(is_above_scan("C:", &roots));
        assert!(!is_above_scan("C:\\Users\\me\\test", &roots));
        assert!(!is_above_scan("C:\\Users\\me\\test\\cache", &roots));
        assert!(!is_above_scan("C:\\Users\\me\\tes", &roots));
        assert!(!is_above_scan("C:\\Users", &[]));
    }
}
