/** Credential files of VPN, mail, backup, DNS and Proxmox ask, also when git prints them out of a repository. */
import { describe, expect, it } from "vitest";
import { classifyCommand } from "../../src/guard/index.ts";

const rule = (command: string) => classifyCommand(command).rule;

describe("credential files", () => {
	it.each([
		"/etc/rclone.conf", "~/.config/rclone/rclone.conf", "/etc/ppp/chap-secrets", "/etc/ppp/pap-secrets", "/etc/pve/priv/token.cfg",
		"/etc/ipsec.secrets", "/etc/swanctl/private/a", "/home/x/work.ovpn", "/etc/openvpn/client/auth.txt", "/var/lib/tailscale/tailscaled.state",
		"/etc/postfix/sasl_passwd", "~/.msmtprc", "~/.smbcredentials", "/etc/borgmatic/config.yaml", "/etc/letsencrypt/cloudflare.ini",
		"/etc/ddclient.conf", "~/.git-credentials", "/etc/config/ddns",
	])("cat %s asks", (path) => {
		expect(rule(`cat ${path}`)).toBe("path.secret-read");
	});

	it.each(["/etc/pve/storage.cfg", "/etc/ppp/options", "/etc/postfix/main.cf", "/etc/openvpn/server.conf", "/etc/letsencrypt/cli.ini"])("cat %s still runs", (path) => {
		expect(rule(`cat ${path}`)).toBe("cmd.cat");
	});

	it("reading a folder or glob that holds one asks", () => {
		expect(rule("cat /etc/ppp/*")).toBe("path.secret-glob");
		expect(rule("cat /etc/pve/priv/*")).toBe("path.secret-glob");
		expect(rule("grep -r token ~/.config/rclone")).not.toBe("cmd.grep");
	});

	it.each([
		"git show HEAD:.ssh/id_rsa", "git show main:etc/rclone.conf", "git show :0:.aws/credentials", "git -C /etc show HEAD:shadow",
		"git cat-file -p HEAD~1:ppp/../.netrc", "git diff HEAD:.pgpass HEAD:notes", "git grep x HEAD:.docker/config.json",
	])("%s asks", (command) => {
		expect(rule(command)).toBe("path.secret-read");
	});

	it.each(["git show HEAD:README.md", "git show :/fix", "git show --format=%h:%s HEAD", "git log --grep a:b"])("%s still runs", (command) => {
		expect(classifyCommand(command).class).toBe("read");
	});
});

describe("a private key by its name, wherever it is asked for", () => {
	it.each([
		"cat id_rsa", "cat ./id_ed25519", "head keys/id_ecdsa", "cat /tmp/id_dsa", "cat id_ed25519_sk",
		"git show HEAD:id_rsa", "git show main:deploy/id_ed25519", "git cat-file -p HEAD:id_rsa",
	])("%s asks", (command) => {
		expect(rule(command)).toBe("path.secret-read");
	});

	it.each(["cat id_rsa.pub", "git show HEAD:id_ed25519.pub", "cat grid_rsa", "cat id_rsa_notes.md"])("%s still runs", (command) => {
		expect(classifyCommand(command).class).toBe("read");
	});
});
