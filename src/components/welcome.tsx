import type { AuthSession } from "../lib/api";
import { GitHubMark } from "./ui";

const example = {
  task: "tiny-contributor-sum",
  before: "ff204b45fdd6",
  after: "752e64e35d37",
  test: "sum.test.js",
};

export function Welcome({ session }: { session: AuthSession }) {
  const signInHref = session.githubSignInAvailable ? "/api/auth/github/start" : "#local-cli";
  const signInLabel = session.githubSignInAvailable
    ? "Sign in and choose a repository"
    : "GitHub sign-in unavailable";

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
          <a href="#local-cli">CLI</a>
        </nav>
      </header>

      <div id="landing-content">
        <section className="landing-hero" aria-labelledby="hero-title">
          <div className="landing-kicker">REVISION-BOUND TEST EVIDENCE</div>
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
              Use the local CLI <span aria-hidden="true">→</span>
            </a>
          </div>
          {!session.githubSignInAvailable && (
            <p className="landing-note">GitHub sign-in is not configured in this environment. The local CLI remains available.</p>
          )}
        </section>

        <section className="landing-proof" id="proof" aria-labelledby="proof-title">
          <div className="section-index">01 / PROOF</div>
          <div className="proof-copy">
            <h2 id="proof-title">A fix should carry its own evidence.</h2>
            <p>
              This is a real focused verification result from the contributor fixture. It is an
              example of the evidence Traceyard records—not a claim that the whole application is
              correct.
            </p>
          </div>
          <figure className="evidence-sheet">
            <figcaption>
              <span>EXAMPLE / LOCAL PROVISIONAL</span>
              <span>FOCUSED SCOPE</span>
            </figcaption>
            <div className="evidence-title">{example.task}</div>
            <div className="evidence-grid">
              <div>
                <span className="evidence-label">BEFORE</span>
                <strong>{example.before}</strong>
                <small>FAILED · 1 test</small>
              </div>
              <div>
                <span className="evidence-label">AFTER</span>
                <strong>{example.after}</strong>
                <small>PASSED · 1 test</small>
              </div>
              <div>
                <span className="evidence-label">TEST</span>
                <strong>{example.test}</strong>
                <small>unchanged</small>
              </div>
            </div>
            <div className="evidence-verdict">
              <span>FOCUSED PASS</span>
              <span>not a full-suite or merge approval</span>
            </div>
          </figure>
        </section>

        <section className="landing-how" id="how" aria-labelledby="how-title">
          <div className="section-index">02 / HOW IT WORKS</div>
          <h2 id="how-title">Reproduce → Fix → Verify</h2>
          <div className="how-grid">
            <article>
              <span>01</span>
              <h3>Reproduce</h3>
              <p>Run the failing test at the commit where it broke, locally or through an authorized agent.</p>
            </article>
            <article>
              <span>02</span>
              <h3>Fix</h3>
              <p>Change the implementation, not the test. Commit the candidate so the revision is clear.</p>
            </article>
            <article>
              <span>03</span>
              <h3>Verify</h3>
              <p>Run that same focused test against the committed fix and keep the limitations visible.</p>
            </article>
          </div>
        </section>

        <section className="landing-cli" id="local-cli" aria-labelledby="cli-title">
          <div>
            <div className="section-index">03 / LOCAL CLI</div>
            <h2 id="cli-title">Use Traceyard where your code lives.</h2>
          </div>
          <div>
            <p>Install the local CLI or connect an MCP-capable coding agent. Repository access stays explicit.</p>
            <code>npx traceyard@0.1.1 setup</code>
          </div>
        </section>
      </div>

      <footer className="landing-footer">
        <span>TRACEYARD / TEST EVIDENCE FOR FIXES</span>
        <nav aria-label="Footer">
          <a href="https://github.com/fysaio/traceyard">GitHub</a>
          <a href="/docs/CLI.md">CLI</a>
          <a href="/docs/MCP.md">MCP</a>
          <span>MIT</span>
        </nav>
      </footer>
    </main>
  );
}
