/**
 * The environment for an npm that installs into a project. `npm run` hands a
 * user's allow-scripts setting on as `npm_config_allow_scripts`, which npm
 * takes for a command-line flag and a project install refuses (EALLOWSCRIPTS).
 * Without the variable npm still reads the setting from .npmrc.
 */
export function npmInstallEnv(host: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...host };
  delete env.npm_config_allow_scripts;
  return env;
}
