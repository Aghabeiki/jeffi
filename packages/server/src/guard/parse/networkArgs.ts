import type { Word } from "../vendor/unbash/types.js";
import { optionTable, parseOptions } from "./argv.ts";

const CURL_OPTIONS = optionTable({
  short: "46aBfGiIjJklnNOpRsSvVZ#",
  long: "append ascii basic cert-status compressed create-dirs digest fail fail-with-body follow get head http1.0 http1.1 http2 http2-prior-knowledge http3 http3-only insecure ipv4 ipv6 location-trusted no-buffer no-clobber no-location no-progress-meter no-proxy-header no-styled-output no-verbose parallel path-as-is progress-bar remote-header-name remote-name remote-name-all retry-all-errors show-error silent tcp-nodelay verbose version next",
  valued: ["A user-agent", "b cookie", "c cookie-jar", "C continue-at", "d data", "D dump-header", "e referer", "E cert", "F form", "H header", "K config", "m max-time", "o output", "P ftp-port", "Q quote", "r range", "t telnet-option", "T upload-file", "U proxy-user", "u user", "w write-out", "X request", "x proxy", "Y speed-limit", "y speed-time", "z time-cond",
    "url", "data-ascii", "data-binary", "data-raw", "data-urlencode", "form-string", "json", "connect-timeout", "retry", "retry-delay", "retry-max-time", "max-redirs", "cacert", "capath", "key", "proxy-header", "noproxy", "preproxy", "socks4", "socks4a", "socks5", "socks5-hostname", "resolve", "connect-to", "request-target", "unix-socket", "abstract-unix-socket", "proto", "proto-redir", "interface", "limit-rate"],
  attached: ["help"],
}).concat([{ short: "L", long: "location" }, { short: "q", long: "disable" }, { short: "g", long: "globoff" }]);
const WGET_OPTIONS = optionTable({
  short: "46bcNpqSvx",
  long: "background continue debug delete-after help no-cache no-check-certificate no-clobber no-cookies no-hsts no-proxy no-verbose page-requisites quiet server-response spider timestamping verbose version",
  valued: ["e execute", "i input-file", "O output-document", "o output-file", "P directory-prefix", "t tries", "T timeout", "U user-agent", "w wait",
    "body-data", "body-file", "config", "header", "http-password", "http-user", "load-cookies", "max-redirect", "method", "password", "post-data", "post-file", "referer", "user"],
}).concat([{ short: "r", long: "recursive" }]);

export function parseNetworkArgs(name: "curl" | "wget", words: readonly Word[]) {
  const parsed = parseOptions(words, name === "curl" ? CURL_OPTIONS : WGET_OPTIONS, {
    dynamicOperands: true, dynamicAttached: true,
  });
  const args = parsed.kind === "parsed" ? parsed : parsed.prefix;
  return { parsed, args, urls: [...args.operands, ...(args.values.get("url") ?? [])] };
}
