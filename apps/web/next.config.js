import process from "node:process";

const api = new URL(process.env.HARNESS_API_ORIGIN ?? "http://127.0.0.1:3001");

if (
  !["http:", "https:"].includes(api.protocol) ||
  api.href !== api.origin + "/"
) {
  throw new Error("HARNESS_API_ORIGIN must be an HTTP or HTTPS origin.");
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: { proxyTimeout: 120_000 },
  logging: {
    incomingRequests: {
      ignore: [/^\/(?:api\/auth|device|login|(?:account|v1)\/history)\b/],
    },
  },
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${api.origin}/api/:path*` },
      {
        source: "/v1/generations/:path*",
        destination: `${api.origin}/v1/generations/:path*`,
      },
      { source: "/v1/usage", destination: `${api.origin}/v1/usage` },
      {
        source: "/v1/usage/report",
        destination: `${api.origin}/v1/usage/report`,
      },
      {
        source: "/v1/devices/:path*",
        destination: `${api.origin}/v1/devices/:path*`,
      },
      {
        source: "/v1/history/:path*",
        destination: `${api.origin}/v1/history/:path*`,
      },
      { source: "/v1/models", destination: `${api.origin}/v1/models` },
      {
        source: "/v1/model-preferences",
        destination: `${api.origin}/v1/model-preferences`,
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "Referrer-Policy", value: "strict-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
