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

const SCOPES: Record<string, string> = {
  "investigations:read": "Read evidence",
  "investigations:run": "Run tests",
};

export function AgentsPage() {
  const { projectId, projects } = useWorkspace(),
    cache = useQueryClient();
  const [revokeTarget, setRevokeTarget] = useState<Grant | null>(null);
  const project = projects.find((p) => p.id === projectId),
    origin = window.location.origin,
    endpoint = origin + "/mcp",
    setupCommand = `npx -y traceyard setup --origin ${origin}`,
    uninstallCommand = "npx -y traceyard uninstall",
    doctorCommand = "npx -y traceyard doctor";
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
        description="Connect your repository to Traceyard once, then use it from the coding agent you already work in."
      />
      <div className="stack-xl">
        <section className="card stack">
          <div className="section-head">
            <h2>Set up Traceyard in a repository</h2>
            <a className="text-link" href="#agent-access">
              Review access
            </a>
          </div>
          <p>
            Run one command from the repository root. It installs the Traceyard project integration
            and configures this account without replacing your existing instructions.
          </p>
          <div className="inline-field">
            <code className="endpoint">{setupCommand}</code>
            <CopyButton value={setupCommand} label="Copy command" />
          </div>
          <ol className="steps">
            <li>
              Run the command in the repository root. Traceyard creates{" "}
              <code>.agents/skills/traceyard/SKILL.md</code>, adds a managed block to{" "}
              <code>AGENTS.md</code>, and adds a small <code>CLAUDE.md</code> import when that file
              does not already import <code>AGENTS.md</code>. Existing text is preserved.
            </li>
            <li>
              Commit those project files and open the repository in your coding agent. The committed
              instructions work across agents, so there is no separate agent profile to maintain.
            </li>
            <li>
              Complete GitHub authorization when prompted, then allow this repository. Traceyard
              uses local tools for your checkout and hosted tools for authorized, pushed revisions.
              It never uploads uncommitted source.
            </li>
          </ol>
          <div className="notice" role="status">
            <strong>What setup changes</strong>
            <p>
              Project files belong in the repository. Local MCP entries are added only for detected
              agent installations, and hosted access is authorized per repository. Re-running setup
              is safe and updates the managed files without touching user-authored content.
            </p>
            <p className="muted">
              Check installation health with <code>{doctorCommand}</code>. Remove Traceyard with{" "}
              <code>{uninstallCommand}</code>; user-authored content is preserved in both cases.
            </p>
          </div>
        </section>

        <section className="card stack">
          <h2>Remote MCP endpoint</h2>
          <p>
            Most repositories only need the setup command above. If your client connects to remote
            MCP servers directly, add this endpoint as <strong>Traceyard</strong>.
          </p>
          <div className="inline-field">
            <code className="endpoint">{endpoint}</code>
            <CopyButton value={endpoint} label="Copy URL" />
          </div>
          <p className="muted">
            The hosted endpoint uses Streamable HTTP with OAuth and needs no API key. Add it as a
            remote MCP server, choose OAuth when asked, finish signing in, and allow this repository
            when prompted. Hosted execution applies only to authorized, pushed revisions; local work
            remains local.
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
                No agent has access yet. Run setup or connect a remote client, then allow this
                repository when asked.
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
