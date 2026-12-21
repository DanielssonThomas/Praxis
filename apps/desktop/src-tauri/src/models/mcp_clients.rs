use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum McpPermission {
    Read,
    Execute,
    Approve,
    Admin,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpClientGrant {
    permissions: Vec<McpPermission>,
    expires_at: f64,
    max_requests: u32,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum McpClientReview {
    List {
        workspace_id: String,
    },
    Update {
        workspace_id: String,
        client_id: String,
        version: u32,
        #[serde(deserialize_with = "Option::deserialize")]
        #[specta(type = Option<McpClientGrant>)]
        grant: Option<McpClientGrant>,
    },
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum McpClientStatus {
    Pending,
    Granted,
    Revoked,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpClient {
    id: String,
    workspace_id: String,
    code: String,
    name: String,
    version: u32,
    status: McpClientStatus,
    requested: Vec<McpPermission>,
    permissions: Vec<McpPermission>,
    expires_at: f64,
    max_requests: u32,
    used: u32,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpClientAudit {
    time: f64,
    client_id: String,
    version: u32,
    event: String,
    request_id: Option<String>,
}

#[derive(Deserialize, Serialize, Type)]
#[serde(untagged)]
pub(crate) enum McpClientResponse {
    Listing {
        clients: Vec<McpClient>,
        audit: Vec<McpClientAudit>,
    },
    Updated {
        client: McpClient,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn only_explicit_null_requests_revocation() {
        let mut operation = json!({"kind":"update","workspaceId":"w","clientId":"c","version":1});
        assert!(from_value::<McpClientReview>(operation.clone()).is_err());
        operation["grant"] = json!(null);
        assert!(matches!(
            from_value::<McpClientReview>(operation.clone()),
            Ok(McpClientReview::Update { grant: None, .. })
        ));
        operation["token"] = json!("ignored");
        assert!(from_value::<McpClientReview>(operation).is_err());
    }
}
