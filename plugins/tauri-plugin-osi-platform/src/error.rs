use serde::{Serialize, Serializer};

pub type Result<T> = std::result::Result<T, Error>;

/// Errors returned by `plugin:osi-platform|*` commands. Serialized to the webview as a plain
/// message string, matching the convention of the official Tauri plugins.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("invalid base64 payload: {0}")]
    Base64(#[from] base64::DecodeError),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("path escapes the OSI Vault: {0}")]
    PathTraversal(String),
    #[error("unknown studio or vault folder: {0}")]
    UnknownStudio(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    #[error("permission denied: {0}")]
    PermissionDenied(String),
    #[error("payload too large: {0}")]
    TooLarge(String),
    #[error("video export: {0}")]
    VideoExport(String),
    #[error("{0} is not available on this platform")]
    Unsupported(&'static str),
    #[error(transparent)]
    Tauri(#[from] tauri::Error),
    #[cfg(target_os = "ios")]
    #[error(transparent)]
    PluginInvoke(#[from] tauri::plugin::mobile::PluginInvokeError),
}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}
