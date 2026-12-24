/** What someone who is not an admin sees of the applets: the sensors the server sends, their own result and their fields. */
import type { MemberApplet } from "@jeffi/shared/protocol";
import { useController, useServerNow } from "../../hooks.ts";
import { hasFilledIn, memberTime, whenText } from "./applets-lib.ts";
import { PageHead } from "./PageHead.tsx";
import { PersonalForm } from "./PersonalForm.tsx";
import { ResultText } from "./ResultText.tsx";

export function MemberList({ applets }: { applets: MemberApplet[] }) {
	const ctl = useController();
	const now = useServerNow(30_000);
	return (
		<>
			<PageHead count={applets.length}>Small programs that run for your home. Here you see what they made for you.</PageHead>
			<ul className="applet-cards">
				{applets.map((applet) => {
					const at = memberTime(applet);
					return (
						<li key={applet.id}>
							<button type="button" className="applet-card" onClick={() => ctl.applets.show({ kind: "applet", id: applet.id })}>
								<span className="applet-card-body">
									<span className="applet-name">{applet.name}</span>
									{applet.sensors.length > 0
										? applet.sensors.map((s, i) => <ResultText key={i} label={s.name} value={s.value ?? "—"} clamp />)
										: applet.result && <ResultText value={applet.result.value} clamp />}
									{hasFilledIn(applet) && (
										<span className="green">
											<span aria-hidden="true">✓</span> You filled in your part
										</span>
									)}
								</span>
								{at !== undefined && <span className="dim applet-when">{whenText(at, now)}</span>}
								<span className="applet-chevron" aria-hidden="true">
									›
								</span>
							</button>
						</li>
					);
				})}
			</ul>
		</>
	);
}

function Block({ title, at, children }: { title: string; at?: number; children: React.ReactNode }) {
	const now = useServerNow(30_000);
	return (
		<section className="applet-section">
			<div className="applet-section-head">
				<h2 className="side-h applet-label">{title}</h2>
				{at !== undefined && <span className="dim">{whenText(at, now)}</span>}
			</div>
			{children}
		</section>
	);
}

export function MemberView({ applet }: { applet: MemberApplet }) {
	const sensorsAt = memberTime({ ...applet, result: undefined });
	const personal = applet.result !== undefined || applet.personalFields.length > 0 || applet.sensors.length === 0;
	return (
		<article>
			<h1 className="applet-title">{applet.name}</h1>
			<p className="dim applet-lead">{applet.description}</p>
			{applet.sensors.length > 0 && (
				<Block title="For everyone" at={sensorsAt}>
					<div className="applet-box">
						{applet.sensors.map((s, i) => (
							<ResultText key={i} label={s.name} value={s.value ?? "—"} />
						))}
					</div>
				</Block>
			)}
			{personal && (
				<Block title="Only for you" at={applet.result?.at}>
					<div className="applet-box">{applet.result ? <ResultText value={applet.result.value} /> : <span className="dim">No result.</span>}</div>
				</Block>
			)}
			{applet.personalFields.length > 0 && (
				<Block title="What it knows about you">
					<PersonalForm key={applet.id} appletId={applet.id} fields={applet.personalFields} saved={applet.fields} />
				</Block>
			)}
		</article>
	);
}
