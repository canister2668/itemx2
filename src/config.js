/* Runtime constants. */
import protocolText from './main-protocol.txt';
import pkg from '../package.json' with { type: 'json' };

export const ITEMX_PROTOCOL_TEXT = protocolText;

export const ITEMX_PLUGIN_VERSION = pkg.version;

const beta = pkg.version.match(/^(\d+)\.(\d+)\.\d+-beta\.(\d+)$/);
export const ITEMX_VERSION_LABEL = beta ? `${beta[1]}.${beta[2]} · BETA ${beta[3]}` : pkg.version;

export const ITEMX_UPDATE_URL = 'https://raw.githubusercontent.com/canister2668/itemx2/main/dist/itemx2.plugin.js';

export const ITEMX_AUX_SETTLE_MS = 1500;
// Slow providers regularly pass 90 s; a timeout discards a reply the provider still bills.
export const ITEMX_AUX_TIMEOUT_MS = 240000;
// Automatic recovery gives up on a message after this many failures; the manual run still works.
export const ITEMX_AUX_AUTO_ATTEMPTS = 3;

export const ITEMX_AUX_PROMPT_REVISION = 3;

// Three grid rows of four, or the rows a phone shows without scrolling.
export const ITEMX_ROOT_PAGE_SIZES = { grid: 12, list: 8 };

export const ITEMX_STORAGE_WARNING_BYTES = 16 * 1024 * 1024;
