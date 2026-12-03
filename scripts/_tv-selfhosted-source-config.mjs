// Optional keyed TV feeds must be inert before acquiring a Redis lock or
// contacting a provider. Hosted entrypoints retain their existing policy.
export function skipUnconfiguredTvSource(source, credentialNames, env = process.env, logger = console) {
  if (env.WM_TV_SELFHOSTED !== '1') return false;
  if (credentialNames.some(name => typeof env[name] === 'string' && env[name].trim())) return false;
  logger.log(`[${source}] SKIPPED: configure ${credentialNames.join(' or ')} to enable this optional TV feed`);
  return true;
}
