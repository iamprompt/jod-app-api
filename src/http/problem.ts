import type { Context } from "hono";

const titles: Record<number, string> = {
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  409: "Conflict", 422: "Unprocessable Content", 500: "Internal Server Error",
};

export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly detail?: string,
  ) {
    super(detail);
  }
}

export function problemResponse(c: Context, problem: Problem, headers?: Headers) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/problem+json");
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.delete("Content-Length");
  responseHeaders.delete("Content-Encoding");
  if (problem.status === 401 && !responseHeaders.has("WWW-Authenticate")) {
    responseHeaders.set("WWW-Authenticate", 'Bearer realm="jod"');
  }

  return new Response(JSON.stringify({
    type: problem.code ? "/problems/" + problem.code.toLowerCase().replaceAll("_", "-") : "about:blank",
    title: titles[problem.status] ?? (problem.status < 500 ? "Client Error" : "Server Error"),
    status: problem.status,
    detail: problem.detail,
    code: problem.code,
  }), { status: problem.status, headers: responseHeaders });
}
