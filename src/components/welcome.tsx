import { useState } from "react";
import type { AuthSession } from "../lib/api";
import { GitHubMark } from "./ui";

const example = {
  task: "tiny-contributor-sum",
  before: "ff204b45fdd6",
  after: "752e64e35d37",
  test: "sum.test.js",
};

export function Welcome({ session }: { session: AuthSession }) {
  const [copied, setCopied] = useState(false);
  const signInHref = session.githubSignInAvailable ? "/api/auth/github/start" : "#local-cli";
  const signInLabel = session.githubSignInAvailable
    ? "Sign in and choose a repository"
    : "GitHub sign-in unavailable";
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText("npx traceyard@0.1.1 setup");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <main className="landing-page">
      <a className="skip-link" href="#landing-content">
        Skip to content
      </a>
      <header className="landing-header">
        <a className="landing-brand" href="/" aria-label="Traceyard home">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
          <span>TRACEYARD</span>
        </a>
        <nav aria-label="Landing page">
          <a href="#proof">Proof</a>
          <a href="#how">How it works</a>
          <a href="#local-cli">Local CLI</a>
          <a href="https://github.com/fysaio/traceyard" target="_blank" rel="noreferrer">
            GitHub
          </a>
        </nav>
      </header>

      <div id="landing-content">
        <section className="landing-hero" aria-labelledby="hero-title">
          <h1 id="hero-title">Fixed? Show the test.</h1>
          <p className="landing-lede">
            Traceyard helps coding agents reproduce a failing test at the revision where it broke,
            then verify the committed fix against that same test.
          </p>
          <div className="landing-actions">
            <a className="landing-button landing-button-primary" href={signInHref}>
              <GitHubMark /> {signInLabel}
            </a>
            <a className="landing-button landing-button-secondary" href="#local-cli">
              Use the local CLI <span aria-hidden="true">↗</span>
            </a>
            <a
              className="landing-star-link"
              href="https://github.com/fysaio/traceyard"
              target="_blank"
              rel="noreferrer"
            >
              <GitHubMark />
              Star the project
            </a>
          </div>
          {!session.githubSignInAvailable && (
            <p className="landing-note">GitHub sign-in is not configured in this environment. The local CLI remains available.</p>
          )}
        </section>

        <section className="landing-proof" id="proof" aria-labelledby="proof-title">
          <div className="proof-copy">
            <h2 id="proof-title">A fix should carry its own evidence.</h2>
            <p>
              Here is a real focused verification result from a contributor fixture. It shows the
              kind of revision-bound evidence Traceyard records, not a claim that the whole
              application is correct.
            </p>
          </div>
          <figure className="evidence-sheet">
            <figcaption>
              <span>Example evidence</span>
              <span>Focused scope</span>
            </figcaption>
            <div className="evidence-title">{example.task}</div>
            <div className="evidence-grid">
              <div>
                <span className="evidence-label">Before</span>
                <strong>{example.before}</strong>
                <small>Failed · 1 test</small>
              </div>
              <div>
                <span className="evidence-label">After</span>
                <strong>{example.after}</strong>
                <small>Passed · 1 test</small>
              </div>
              <div>
                <span className="evidence-label">Test</span>
                <strong>{example.test}</strong>
                <small>Unchanged</small>
              </div>
            </div>
            <div className="evidence-verdict">
              <span>Focused pass</span>
              <span>Not a full-suite or merge approval</span>
            </div>
          </figure>
        </section>

        <section className="landing-how" id="how" aria-labelledby="how-title">
          <h2 id="how-title">Reproduce. Fix. Verify.</h2>
          <div className="how-grid">
            <article>
              <h3>Reproduce</h3>
              <p>Run the failing test at the commit where it broke, locally or through an authorized agent.</p>
            </article>
            <article>
              <h3>Fix</h3>
              <p>Change the implementation, not the test. Commit the candidate so the revision is clear.</p>
            </article>
            <article>
              <h3>Verify</h3>
              <p>Run that same focused test against the committed fix and keep the limitations visible.</p>
            </article>
          </div>
        </section>

        <section className="landing-cli" id="local-cli" aria-labelledby="cli-title">
          <div>
            <h2 id="cli-title">Use Traceyard where your code lives.</h2>
          </div>
          <div>
            <p>Install the local CLI or connect an MCP-capable coding agent. You choose which repository it can access.</p>
            <div className="landing-install">
              <code>npx traceyard@0.1.1 setup</code>
              <button
                className="landing-copy"
                type="button"
                onClick={() => void handleCopy()}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        </section>
      </div>

      <footer className="landing-footer">
        <span>Traceyard helps teams show how a fix was checked.</span>
        <nav aria-label="Footer">
          <a href="#proof">Proof</a>
          <a href="#how">How it works</a>
          <a href="#local-cli">Local CLI</a>
          <a href="https://github.com/fysaio/traceyard" target="_blank" rel="noreferrer">GitHub</a>
          <a href="https://github.com/fysaio/traceyard/blob/main/docs/CLI.md" target="_blank" rel="noreferrer">CLI</a>
          <a href="https://github.com/fysaio/traceyard/blob/main/docs/MCP.md" target="_blank" rel="noreferrer">MCP</a>
          <span>MIT</span>
        </nav>
      </footer>
    </main>
  );
}
