import express from "express";
import helmet from "helmet";

const app = express();
const PORT = process.env.PORT || 3000;

// Only domains explicitly listed here can be fetched.
// Add domains only when you own them or have permission to access them this way.
const ALLOWED_HOSTS = new Set([
  "example.com",
  "www.example.com"
]);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.static("public"));

app.get("/fetch", async (req, res) => {
  try {
    const raw = req.query.url;
    if (typeof raw !== "string" || raw.length > 2000) {
      return res.status(400).send("Please provide a valid URL.");
    }

    const target = new URL(raw);
    if (target.protocol !== "https:") {
      return res.status(400).send("Only HTTPS websites are supported.");
    }
    if (!ALLOWED_HOSTS.has(target.hostname)) {
      return res.status(403).send("This website is not on the approved domain list.");
    }

    const upstream = await fetch(target, {
      redirect: "manual",
      headers: { "User-Agent": "WebPortal/1.0" },
      signal: AbortSignal.timeout(10000)
    });

    // Do not follow redirects to a different host.
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get("location");
      if (location) {
        const redirected = new URL(location, target);
        if (redirected.protocol !== "https:" ||
            !ALLOWED_HOSTS.has(redirected.hostname)) {
          return res.status(403).send("Redirect destination is not approved.");
        }
        return res.redirect(307, `/fetch?url=${encodeURIComponent(redirected.href)}`);
      }
    }

    const type = upstream.headers.get("content-type") || "";
    if (!type.includes("text/html") && !type.includes("text/plain")) {
      return res.status(415).send("This demo only displays HTML and plain text.");
    }

    res.status(upstream.status);
    res.set("Content-Type", type);
    res.set("Cache-Control", "no-store");
    res.send(await upstream.text());
  } catch {
    res.status(400).send("Could not load that page. Check the address and try again.");
  }
});

app.listen(PORT, () => {
  console.log(`Web Portal running on port ${PORT}`);
});