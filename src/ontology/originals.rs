//! Files a person edits, as opposed to files a program made from them.
//!
//! A `.psd` can be exported to a `.png`. Nothing exports a `.png` to a `.psd`.
//! So a file of one of these types is never "made from" its neighbour, however
//! well the names and dates line up, and it is never safe to remove for being
//! easy to make again.
//!
//! This is the only list of such types. The rule that labels design files as
//! sources reads the first half of it.

use std::path::Path;

/// Design files. Also the input to `rule:ext-design-source`.
pub const DESIGN_SOURCES: &[&str] = &["psd", "ai", "ae", "xd", "aep", "sketch", "fig"];

const OTHER_ORIGINALS: &[&str] = &[
    // Design and drawing
    "psb", "indd", "idml", "afdesign", "afphoto", "afpub", "xcf", "kra", "clip", "procreate", "cdr", "svg", "eps",
    // Documents
    "doc", "docx", "odt", "rtf", "pages", "xls", "xlsx", "ods", "numbers", "ppt", "pptx", "odp", "key", "tex", "md",
    // Camera originals
    "raw", "dng", "cr2", "cr3", "nef", "arw", "orf", "rw2", "raf", "heic",
    // 3D and CAD
    "blend", "max", "ma", "mb", "c4d", "skp", "dwg", "dxf", "f3d", "step", "stp", "zpr", "ztl",
    // Video, audio and code projects
    "prproj", "drp", "veg", "fcpxml", "als", "flp", "logicx", "ptx", "ipynb",
];

/// True when `path` names a file of a type that people edit by hand.
pub fn is_original(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            DESIGN_SOURCES
                .iter()
                .chain(OTHER_ORIGINALS)
                .any(|original| extension.eq_ignore_ascii_case(original))
        })
}
