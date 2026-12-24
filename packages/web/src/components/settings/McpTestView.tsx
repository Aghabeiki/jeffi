/** The result of an MCP test (a saved server or the editor's draft): connected with its tools, or the reason it failed. */
import type { McpTestResult } from "@jeffi/shared/protocol";

export function McpTestView({ result, onSwitchToOAuth }: { result: McpTestResult | "busy"; onSwitchToOAuth?: () => void }) {
	if (result === "busy")
		return (
			<p className="test-result dim" role="status">
				testing…
			</p>
		);
	if (!result.ok)
		return (
			<div data-testid="mcp-test-failed">
				<p className="ep-error" role="alert" data-testid="mcp-test-error">
					✗ {result.error}
				</p>
				{result.authError === "oauth" && (
					<p className="mcp-oauth-offer dim small" data-testid="mcp-test-oauth">
						This server wants people to sign in (OAuth), not a token.{" "}
						{onSwitchToOAuth && (
							<button type="button" className="btn btn-small" onClick={onSwitchToOAuth} data-testid="mcp-switch-oauth">
								Switch to OAuth
							</button>
						)}
					</p>
				)}
			</div>
		);
	return (
		<div className="mcp-test" data-testid="mcp-test-ok">
			<p className="green">
				✓ connected{result.serverName ? ` to ${result.serverName}` : ""} · {result.tools.length} tool{result.tools.length === 1 ? "" : "s"}
			</p>
			{result.instructions && (
				<details open>
					<summary className="dim">Instructions it sends (they go into the agent's prompt as this server's guidance)</summary>
					<pre className="mcp-instructions" data-testid="mcp-test-instructions">
						{result.instructions}
					</pre>
				</details>
			)}
			<ul className="mcp-test-tools">
				{result.tools.map((t) => (
					<li key={t.name}>
						<code>{t.name}</code> {t.readOnlyHint ? <span className="green small">read-only</span> : null} {t.destructiveHint ? <span className="red small">destructive</span> : null}{" "}
						<span className="dim small">{t.description}</span>
					</li>
				))}
			</ul>
		</div>
	);
}
