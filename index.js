import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import mailchimp from "@mailchimp/mailchimp_marketing";

const API_KEY = process.env.MAILCHIMP_API_KEY;
const SERVER_PREFIX = process.env.MAILCHIMP_SERVER_PREFIX; // e.g. "us1"

if (!API_KEY || !SERVER_PREFIX) {
  console.error(
    "Missing required env vars: MAILCHIMP_API_KEY, MAILCHIMP_SERVER_PREFIX"
  );
  process.exit(1);
}

mailchimp.setConfig({ apiKey: API_KEY, server: SERVER_PREFIX });

// ── helpers ──────────────────────────────────────────────────────────────────

function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function err(e) {
  const msg = e?.response?.body
    ? JSON.stringify(e.response.body)
    : e?.message ?? String(e);
  return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
}

// ── tool definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "list_audiences",
    description: "List all Mailchimp audiences (mailing lists).",
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "number", description: "Max results to return (default 10)" },
      },
    },
  },
  {
    name: "get_audience",
    description: "Get details for a specific audience by list ID.",
    inputSchema: {
      type: "object",
      properties: {
        list_id: { type: "string", description: "Audience/list ID" },
      },
      required: ["list_id"],
    },
  },
  {
    name: "get_members",
    description: "Get members of an audience.",
    inputSchema: {
      type: "object",
      properties: {
        list_id: { type: "string", description: "Audience/list ID" },
        count: { type: "number", description: "Number of members to return (default 20)" },
        offset: { type: "number", description: "Pagination offset (default 0)" },
        status: {
          type: "string",
          enum: ["subscribed", "unsubscribed", "cleaned", "pending", "archived"],
          description: "Filter by subscription status",
        },
      },
      required: ["list_id"],
    },
  },
  {
    name: "get_member",
    description: "Get a specific member from an audience by email address.",
    inputSchema: {
      type: "object",
      properties: {
        list_id: { type: "string", description: "Audience/list ID" },
        email: { type: "string", description: "Member email address" },
      },
      required: ["list_id", "email"],
    },
  },
  {
    name: "add_member",
    description: "Add or resubscribe a member to an audience.",
    inputSchema: {
      type: "object",
      properties: {
        list_id: { type: "string", description: "Audience/list ID" },
        email: { type: "string", description: "Email address" },
        status: {
          type: "string",
          enum: ["subscribed", "pending"],
          description: "Subscription status (default: subscribed)",
        },
        first_name: { type: "string" },
        last_name: { type: "string" },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tags to apply to the member",
        },
      },
      required: ["list_id", "email"],
    },
  },
  {
    name: "update_member",
    description: "Update an existing member's details in an audience.",
    inputSchema: {
      type: "object",
      properties: {
        list_id: { type: "string", description: "Audience/list ID" },
        email: { type: "string", description: "Member email address" },
        status: {
          type: "string",
          enum: ["subscribed", "unsubscribed", "pending", "archived"],
        },
        first_name: { type: "string" },
        last_name: { type: "string" },
      },
      required: ["list_id", "email"],
    },
  },
  {
    name: "archive_member",
    description: "Archive (remove) a member from an audience.",
    inputSchema: {
      type: "object",
      properties: {
        list_id: { type: "string", description: "Audience/list ID" },
        email: { type: "string", description: "Member email address" },
      },
      required: ["list_id", "email"],
    },
  },
  {
    name: "search_members",
    description: "Search for members across all audiences by email or name.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (email or name)" },
        list_id: { type: "string", description: "Limit search to a specific audience (optional)" },
      },
      required: ["query"],
    },
  },
  {
    name: "list_campaigns",
    description: "List Mailchimp campaigns.",
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "number", description: "Max results (default 10)" },
        status: {
          type: "string",
          enum: ["save", "paused", "schedule", "sending", "sent"],
          description: "Filter by status",
        },
      },
    },
  },
  {
    name: "get_campaign",
    description: "Get details for a specific campaign.",
    inputSchema: {
      type: "object",
      properties: {
        campaign_id: { type: "string", description: "Campaign ID" },
      },
      required: ["campaign_id"],
    },
  },
  {
    name: "create_campaign",
    description: "Create a new regular email campaign.",
    inputSchema: {
      type: "object",
      properties: {
        list_id: { type: "string", description: "Audience/list ID to send to" },
        subject_line: { type: "string", description: "Email subject line" },
        from_name: { type: "string", description: "Sender display name" },
        reply_to: { type: "string", description: "Reply-to email address" },
        preview_text: { type: "string", description: "Preview text shown in inbox" },
      },
      required: ["list_id", "subject_line", "from_name", "reply_to"],
    },
  },
  {
    name: "get_campaign_report",
    description: "Get performance report for a sent campaign.",
    inputSchema: {
      type: "object",
      properties: {
        campaign_id: { type: "string", description: "Campaign ID" },
      },
      required: ["campaign_id"],
    },
  },
];

// ── email → subscriber hash (MD5) ────────────────────────────────────────────

import { createHash } from "crypto";

function subscriberHash(email) {
  return createHash("md5").update(email.toLowerCase().trim()).digest("hex");
}

// ── tool handlers ─────────────────────────────────────────────────────────────

async function handleTool(name, args) {
  switch (name) {
    case "list_audiences": {
      const res = await mailchimp.lists.getAllLists({
        count: args.count ?? 10,
        fields: ["lists.id", "lists.name", "lists.stats", "lists.date_created"],
      });
      return ok(res.lists);
    }

    case "get_audience": {
      const res = await mailchimp.lists.getList(args.list_id);
      return ok(res);
    }

    case "get_members": {
      const res = await mailchimp.lists.getListMembersInfo(args.list_id, {
        count: args.count ?? 20,
        offset: args.offset ?? 0,
        ...(args.status && { status: args.status }),
        fields: [
          "members.id",
          "members.email_address",
          "members.full_name",
          "members.status",
          "members.tags",
          "members.timestamp_opt",
          "total_items",
        ],
      });
      return ok({ total_items: res.total_items, members: res.members });
    }

    case "get_member": {
      const res = await mailchimp.lists.getListMember(
        args.list_id,
        subscriberHash(args.email)
      );
      return ok(res);
    }

    case "add_member": {
      const body = {
        email_address: args.email,
        status: args.status ?? "subscribed",
        merge_fields: {},
      };
      if (args.first_name) body.merge_fields.FNAME = args.first_name;
      if (args.last_name) body.merge_fields.LNAME = args.last_name;
      if (args.tags?.length) body.tags = args.tags;

      const res = await mailchimp.lists.addListMember(args.list_id, body);
      return ok({ id: res.id, email: res.email_address, status: res.status });
    }

    case "update_member": {
      const body = { merge_fields: {} };
      if (args.status) body.status = args.status;
      if (args.first_name) body.merge_fields.FNAME = args.first_name;
      if (args.last_name) body.merge_fields.LNAME = args.last_name;

      const res = await mailchimp.lists.updateListMember(
        args.list_id,
        subscriberHash(args.email),
        body
      );
      return ok({ id: res.id, email: res.email_address, status: res.status });
    }

    case "archive_member": {
      await mailchimp.lists.deleteListMember(
        args.list_id,
        subscriberHash(args.email)
      );
      return ok({ archived: true, email: args.email });
    }

    case "search_members": {
      const params = { query: args.query };
      if (args.list_id) params.list_id = args.list_id;
      const res = await mailchimp.searchMembers.search(args.query, params);
      return ok(res.exact_matches ?? res);
    }

    case "list_campaigns": {
      const params = { count: args.count ?? 10, sort_field: "create_time", sort_dir: "DESC" };
      if (args.status) params.status = args.status;
      const res = await mailchimp.campaigns.list(params);
      return ok(
        res.campaigns.map((c) => ({
          id: c.id,
          type: c.type,
          status: c.status,
          subject_line: c.settings?.subject_line,
          send_time: c.send_time,
          emails_sent: c.emails_sent,
        }))
      );
    }

    case "get_campaign": {
      const res = await mailchimp.campaigns.get(args.campaign_id);
      return ok(res);
    }

    case "create_campaign": {
      const res = await mailchimp.campaigns.create({
        type: "regular",
        recipients: { list_id: args.list_id },
        settings: {
          subject_line: args.subject_line,
          from_name: args.from_name,
          reply_to: args.reply_to,
          ...(args.preview_text && { preview_text: args.preview_text }),
        },
      });
      return ok({ id: res.id, status: res.status, web_id: res.web_id });
    }

    case "get_campaign_report": {
      const res = await mailchimp.reports.getCampaignReport(args.campaign_id);
      return ok({
        id: res.id,
        subject_line: res.campaign_title,
        emails_sent: res.emails_sent,
        opens: res.opens,
        clicks: res.clicks,
        unsubscribes: res.unsubscribes,
        send_time: res.send_time,
      });
    }

    default:
      return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
}

// ── server setup ──────────────────────────────────────────────────────────────

const server = new Server(
  { name: "mailchimp-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    return await handleTool(request.params.name, request.params.arguments ?? {});
  } catch (e) {
    return err(e);
  }
});

// HTTP/SSE server so Claude can connect via URL
const app = express();
const PORT = process.env.PORT || 3001;
const transports = {};

// Allow all origins (needed for Claude desktop app)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

app.get("/sse", async (req, res) => {
  const transport = new SSEServerTransport("/messages", res);
  transports[transport.sessionId] = transport;
  res.on("close", () => delete transports[transport.sessionId]);
  await server.connect(transport);
});

app.post("/messages", express.json(), async (req, res) => {
  const sessionId = req.query.sessionId;
  const transport = transports[sessionId];
  if (transport) {
    await transport.handlePostMessage(req, res);
  } else {
    res.status(400).json({ error: "No session found" });
  }
});

app.listen(PORT, () => {
  console.log(`Mailchimp MCP server running at http://localhost:${PORT}/sse`);
});
