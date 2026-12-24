// Registers the counter_workers slash commands with Discord.
//
// Environment:
//   DISCORD_APPLICATION_ID  (required) application snowflake
//   DISCORD_BOT_TOKEN        (required) bot token
//   DISCORD_GUILD_ID         (optional) register guild commands (instant) instead of global
//
// Usage: node workers/sync.mjs

const MANIFEST = [
  {
    name: "counter",
    type: 1,
    description: "Start a counter",
    options: [
      {
        type: 4,
        name: "start",
        description: "Starting count",
        required: true,
      },
    ],
  },
  {
    name: "slow",
    type: 1,
    description: "Fetch a URL in the background",
    options: [
      {
        type: 3,
        name: "url",
        description: "URL to fetch",
        required: true,
      },
    ],
  },
  {
    name: "upload",
    type: 1,
    description: "Upload an image as a followup",
    options: [],
  },
];

const applicationId = process.env.DISCORD_APPLICATION_ID;
const botToken = process.env.DISCORD_BOT_TOKEN;
const guildId = process.env.DISCORD_GUILD_ID ?? "";

if (!applicationId || !botToken) {
  console.error("sync: DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN are required");
  process.exit(1);
}

const base = `https://discord.com/api/v10/applications/${applicationId}`;
const url = guildId.length > 0 ? `${base}/guilds/${guildId}/commands` : `${base}/commands`;

const response = await fetch(url, {
  method: "PUT",
  headers: {
    Authorization: `Bot ${botToken}`,
    "User-Agent": "DiscordBot (https://github.com/kyza/blood-discord-http, 0.1.0)",
    "Content-Type": "application/json",
  },
  body: JSON.stringify(MANIFEST),
});

if (!response.ok) {
  console.error(`sync: PUT ${url} -> ${response.status} ${await response.text()}`);
  process.exit(1);
}

console.log(`sync: registered ${MANIFEST.length} commands at ${url}`);
