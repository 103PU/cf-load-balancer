export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const instance = env.INSTANCE || "unknown";

    if (url.searchParams.get("fail") === instance.toLowerCase() || url.searchParams.get("fail") === "1") {
      return Response.json({ instance, error: "simulated outage" }, { status: 503 });
    }

    return Response.json({
      instance,
      method: request.method,
      path: url.pathname + url.search,
      host: url.host,
      clientIp: request.headers.get("cf-connecting-ip"),
      forwardedFor: request.headers.get("x-forwarded-for"),
      forwardedProto: request.headers.get("x-forwarded-proto")
    });
  }
};
