const { readFileSync } = require('node:fs');

const WEBHOOK_SIGNING_FLAGS = [
  '--webhook-signing-agent-type',
  '--webhook-signing-jwks-url',
  '--webhook-signing-jwks-file',
];

function isFlagValue(value) {
  return value !== undefined && !value.startsWith('--') && value !== '-H';
}

function readFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] !== undefined && !args[idx + 1].startsWith('--')) return args[idx + 1];
  const eqArg = args.find(arg => arg.startsWith(`${flag}=`));
  return eqArg ? eqArg.slice(flag.length + 1) : null;
}

function webhookSigningValueIndices(args) {
  return new Set(
    args.flatMap((arg, i) => (WEBHOOK_SIGNING_FLAGS.includes(arg) && isFlagValue(args[i + 1]) ? [i + 1] : []))
  );
}

function extractWebhookSigningOptions(args, agentUrl, { receiverActive, protocol, connection } = {}) {
  const [agentType, jwksUrl, jwksFile] = WEBHOOK_SIGNING_FLAGS.map(flag => {
    const value = readFlagValue(args, flag);
    if ((!value?.trim() || value === '-H') && args.some(arg => arg === flag || arg.startsWith(`${flag}=`))) {
      throw new Error(`${flag} requires a value.`);
    }
    return value;
  });
  if (!jwksFile && !jwksUrl && !(receiverActive && typeof agentUrl === 'string' && agentUrl)) return null;

  const { StaticJwksResolver, HttpsJwksResolver, ResolvedAgentJwksResolver } = require('../dist/lib/signing/server.js');
  if (jwksFile) {
    let keys;
    try {
      keys = JSON.parse(readFileSync(jwksFile, 'utf8'))?.keys;
    } catch (error) {
      throw new Error(`--webhook-signing-jwks-file: ${error.message}`, { cause: error });
    }
    if (!Array.isArray(keys) || keys.some(key => typeof key?.kid !== 'string' || !key.kid)) {
      throw new Error('--webhook-signing-jwks-file requires a JWKS object with a keys array of identified keys.');
    }
    if (new Set(keys.map(key => key.kid)).size !== keys.length) {
      throw new Error('--webhook-signing-jwks-file contains duplicate key identifiers.');
    }
    return { webhook_signing: { jwks: new StaticJwksResolver(keys) } };
  }
  if (jwksUrl) {
    let url;
    try {
      url = new URL(jwksUrl);
    } catch {
      throw new Error('--webhook-signing-jwks-url requires a valid HTTPS URL.');
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('--webhook-signing-jwks-url requires an HTTPS URL without embedded credentials.');
    }
    return { webhook_signing: { jwks: new HttpsJwksResolver(url.href) } };
  }

  const {
    SignatureDirectoryResolver,
    InMemoryOriginRevocationStore,
    OriginRevocationResolver,
  } = require('../dist/lib/identity-3.3/index.js');
  const directory = new SignatureDirectoryResolver();
  const fetchCapabilities =
    (connection?.auth || connection?.headers) && new URL(agentUrl).protocol === 'https:'
      ? async () => {
          const { getOrCreateClient, getOrDiscoverStoryboardProfile } = require('../dist/lib/testing/client.js');
          const { step, profile } = await getOrDiscoverStoryboardProfile(
            getOrCreateClient(agentUrl, connection),
            connection
          );
          if (!step.passed || !profile.raw_capabilities) throw new Error('Agent capabilities are unavailable.');
          return profile.raw_capabilities;
        }
      : undefined;
  return {
    webhook_signing: {
      jwks: new ResolvedAgentJwksResolver(agentUrl, protocol, {
        agentType: agentType ?? 'sales',
        legacyWebhookFallback: true,
        ...(fetchCapabilities && { fetchCapabilities }),
      }),
      webBotAuth: {
        directory,
        revocation: new OriginRevocationResolver({ directory, store: new InMemoryOriginRevocationStore() }),
      },
    },
  };
}

module.exports = { extractWebhookSigningOptions, readFlagValue, webhookSigningValueIndices };
