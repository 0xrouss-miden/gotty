import { prepareVersion } from './version.mjs';

const [version, ...extra] = process.argv.slice(2);
if (!version || extra.length) throw new Error('Run npm run beta:prepare -- <version> with one private development version.');
prepareVersion(version);
console.log('Prepared @gotty/miden ' + version + '. Review and commit the changes before running npm run beta:verify.');
