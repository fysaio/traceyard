import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CopyButton,
  ErrorMessage,
  Icon,
  Modal,
  PageHeader,
  Spinner,
  formatTime,
} from "../components/ui";
import { useWorkspace } from "../lib/workspace";
import { integrationRequest } from "../lib/integrations-api";

interface Grant {
  id: string;
  name: string;
  scopes_json: string;
  created_at: string;
  revoked_at: string | null;
}

const setupRequest = (endpoint: string) =>
  `Set up Traceyard for me. Do the steps yourself and only stop when something needs my approval.

1. Add a remote MCP server named traceyard to your own MCP settings. It uses Streamable HTTP with OAuth at ${endpoint}. In Antigravity, set serverUrl in ~/.gemini/config/mcp_config.json (under USERPROFILE on Windows). In other clients, use their own way of adding a remote server. Keep every existing server and setting.
2. This is a hosted server. Do not install a package, clone a repository or start a local server.
3. Start sign-in. Give me the link or the exact button to press, and wait. I will complete sign-in and consent myself.
4. Call the inspect tool with section "capabilities". If it returns PROJECT_ACCESS_REQUIRED, give me the link, wait, then call it again. If it returns PROJECT_SELECTION_REQUIRED, ask me which project.
5. Tell me which repository you can reach and which Traceyard tools are available.

If you cannot add the server yourself, say so and give me the shortest steps to add it.`;

const SCOPES: Record<string, string> = {
  "investigations:read": "Read evidence",
  "investigations:run": "Run tests",
};

export function AgentsPage() {
  const { projectId, projects } = useWorkspace(),
    cache = useQueryClient();
  const [revokeTarget, setRevokeTarget] = useState<Grant | null>(null);
  const project = projects.find((p) => p.id === projectId),
    endpoint = window.location.origin + "/mcp";
  const setup = setupRequest(endpoint);
  const grants = useQuery({
    queryKey: ["agent-connections", projectId],
    queryFn: () => integrationRequest<{ items: Grant[] }>(projectId, "agent-connections"),
    enabled: !!projectId,
    refetchOnWindowFocus: true,
    refetchInterval: (q) => (q.state.data?.items.some((g) => !g.revoked_at) ? false : 15000),
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      integrationRequest(
        projectId,
        `agent-connections/${encodeURIComponent(id)}/revoke`,
        "POST",
        {},
      ),
    onSuccess: () => {
      setRevokeTarget(null);
      void cache.invalidateQueries({ queryKey: ["agent-connections", projectId] });
    },
  });

  return (
    <div className="page">
      <PageHeader
        title="Agents & MCP"
        description="Connect a coding agent to reproduce failures, inspect retained evidence, and verify a fix for the selected repository."
      />
      <div className="stack-xl">
        <section className="card stack">
          <div className="section-head">
            <h2>Connect an agent</h2>
            <a className="text-link" href="#agent-access">
              Review access
            </a>
          </div>
          <p className="muted">
            Copy the setup request and paste it into your agent. It connects to the hosted server
            and tells you when to sign in and allow a repository.
          </p>
          <div>
            <CopyButton value={setup} label="Copy setup request" />
          </div>
          <details>
            <summary>Read the request</summary>
            <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{setup}</p>
          </details>
          <p className="muted">
            No API key or local install is needed. Your agent needs remote MCP with OAuth. Only you
            can approve access, and you can revoke it below.
          </p>
        </section>

        {project && (
          <section className="stack" id="agent-access">
            <div className="section-head">
              <h2 className="section-title">Access to {project.repository ?? project.name}</h2>
              <button
                className="btn ghost"
                disabled={grants.isFetching}
                onClick={() => void grants.refetch()}
              >
                <Icon name={grants.isFetching ? "spinner" : "refresh"} />
                Refresh
              </button>
            </div>
            {grants.isPending ? (
              <Spinner label="Loading agents…" />
            ) : grants.isError ? (
              <ErrorMessage error={grants.error} />
            ) : grants.data.items.length ? (
              <div className="list">
                {grants.data.items.map((g) => (
                  <div className="row" key={g.id}>
                    <Icon name="agent" />
                    <div className="row-main">
                      <strong className="truncate">{g.name}</strong>
                      <span className="muted truncate">
                        {(JSON.parse(g.scopes_json) as string[])
                          .filter((scope) => SCOPES[scope])
                          .map((scope) => SCOPES[scope])
                          .join(" · ")}
                        {" · Added "}
                        {formatTime(g.created_at)}
                      </span>
                    </div>
                    {g.revoked_at ? (
                      <span className="muted">Revoked</span>
                    ) : (
                      <button
                        className="btn"
                        onClick={() => {
                          revoke.reset();
                          setRevokeTarget(g);
                        }}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted">
                No agent has access yet. Connect one above, then allow this repository when it asks.
              </p>
            )}
          </section>
        )}
      </div>
      {revokeTarget && (
        <Modal
          title="Revoke access?"
          close={() => setRevokeTarget(null)}
          footer={
            <>
              <button className="btn" onClick={() => setRevokeTarget(null)}>
                Keep access
              </button>
              <button
                className="btn danger"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(revokeTarget.id)}
              >
                {revoke.isPending ? "Revoking…" : "Revoke"}
              </button>
            </>
          }
        >
          <p>
            {revokeTarget.name} will lose access to this repository. You can allow it again later.
          </p>
          <ErrorMessage error={revoke.error} />
        </Modal>
      )}
    </div>
  );
}
