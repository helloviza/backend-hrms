import axios from "axios";

export async function fetchTboStaticData(url: string, init: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
  const response = await axios.request<string>({
    url,
    method: init.method || "GET",
    headers,
    data: init.body,
    signal: init.signal ?? undefined,
    responseType: "text",
    transformResponse: [(data) => data],
    validateStatus: () => true,
  });
  const body = response.status === 204 || response.status === 304
    ? null
    : typeof response.data === "string" ? response.data : String(response.data ?? "");
  return new Response(body, { status: response.status, statusText: response.statusText });
}
