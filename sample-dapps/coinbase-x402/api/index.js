import express from "express";
import { paymentMiddleware } from "x402-express";
import dotenv from "dotenv";
import path from "path";
import http from "http";
import https from "https";
import { log } from "../utils/log.js";
import { videoAccessHandler } from "../handlers/videoAccessHandler.js";

dotenv.config();

function fetchFacilitatorViaHttps(url, init = {}, redirectCount = 0) {
  const MAX_REDIRECTS = 5;

  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const method = (init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    headers.delete("content-length");
    headers.delete("Content-Length");

    let bodyBuffer;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") {
        bodyBuffer = Buffer.from(init.body, "utf8");
      } else if (init.body instanceof Uint8Array) {
        bodyBuffer = Buffer.from(init.body);
      } else if (Buffer.isBuffer(init.body)) {
        bodyBuffer = init.body;
      } else {
        bodyBuffer = Buffer.from(String(init.body), "utf8");
      }
      headers.set("Content-Length", String(bodyBuffer.length));
    }

    const requestLib = target.protocol === "http:" ? http : https;
    const req = requestLib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "http:" ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        method,
        headers: Object.fromEntries(headers.entries()),
      },
      (res) => {
        const statusCode = res.statusCode || 500;
        const location = res.headers.location;
        const isRedirect = [301, 302, 303, 307, 308].includes(statusCode);

        if (isRedirect && location) {
          if (redirectCount >= MAX_REDIRECTS) {
            reject(new Error("Too many redirects from facilitator"));
            return;
          }

          const redirectUrl = new URL(location, target).toString();
          let nextInit = { ...init };

          if ([301, 302, 303].includes(statusCode) && method === "POST") {
            nextInit = { ...nextInit, method: "GET", body: undefined };
          }

          resolve(fetchFacilitatorViaHttps(redirectUrl, nextInit, redirectCount + 1));
          return;
        }

        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const responseBody = Buffer.concat(chunks);
          resolve(
            new Response(responseBody, {
              status: statusCode,
              statusText: res.statusMessage || "",
              headers: res.headers,
            })
          );
        });
      }
    );

    req.on("error", reject);

    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

function installFacilitatorFetchWorkaround(facilitatorUrl) {
  const originalFetch = globalThis.fetch?.bind(globalThis);
  if (!originalFetch) return;

  globalThis.fetch = async (input, init = {}) => {
    const requestUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input?.url;

    const isFacilitatorCall =
      typeof requestUrl === "string" &&
      requestUrl.startsWith(facilitatorUrl) &&
      ["/verify", "/settle", "/supported", "/discovery/resources"].some((suffix) =>
        requestUrl.includes(suffix)
      );

    if (!isFacilitatorCall) {
      return originalFetch(input, init);
    }

    return fetchFacilitatorViaHttps(requestUrl, init);
  };
}

// Create and configure the Express app
const app = express();

// Use Base Sepolia (testnet) for development
const network = "base-sepolia";
const facilitatorObj = { url: "https://x402.org/facilitator" };
installFacilitatorFetchWorkaround(facilitatorObj.url);

// Serve static files from the public directory
app.use(express.static(path.join(process.cwd(), "public")));

app.use(express.json());

// x402 payment middleware configuration
app.use(
  paymentMiddleware(
    process.env.WALLET_ADDRESS, // your receiving wallet address
    {
      // Protect the premium content route itself
      "GET /video-content": {
        price: "$0.10", // Set your desired price
        network: network,
      },
    },
    facilitatorObj
  )
);

// Add request logging middleware
app.use((req, res, next) => {
  const start = Date.now();
  log(`${req.method} ${req.url}`);
  log(`Request Headers: ${JSON.stringify(req.headers)}`);
  res.on("finish", () => {
    const duration = Date.now() - start;
    log(`${req.method} ${req.url} - ${res.statusCode} (${duration}ms)`);
  });
  next();
});

// Authentication endpoint - just redirects to the authenticated content
app.get("/authenticate", (req, res) => {
  log("Payment successful, redirecting to video content");
  res.redirect("/video-content");
});

// Video content endpoint - serves the authenticated content
app.get("/video-content", videoAccessHandler);

// Serve the home page
app.get("/", (req, res) => {
  res.sendFile(path.join(process.cwd(), "public", "index.html"));
});

// Handle 404s
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

// Export the app for Vercel serverless functions
export default app;

// Start the server for local development
const PORT = process.env.PORT || 4021;
app.listen(PORT, () => {
  log(`Server is running on http://localhost:${PORT}`);
});
