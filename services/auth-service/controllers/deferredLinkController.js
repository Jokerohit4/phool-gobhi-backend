import { recordRequestError } from '../utils/logger.js';
import { recordDeferredLink, claimDeferredLink } from '../services/deferredLinkService.js';

// Public, unauthenticated. The website's server posts the visitor's address in
// the body (it cannot arrive any other way: the browser never talks to the
// gateway). The worst a forged row does is preselect a goal for someone else's
// install, which the person can change on the next screen.
export const postDeferredLink = async (req, res) => {
  try {
    const { journey, platform, clientIp } = req.body ?? {};
    await recordDeferredLink({ journey, platform, clientIp });
    res.status(202).json({ data: { accepted: true } });
  } catch (err) {
    recordRequestError(err);
    res.status(500).json({ error: 'Server error' });
  }
};

// The app asks once on first launch. The address is the one the gateway saw,
// passed on as x-client-ip (the gateway overwrites any value the caller sent).
export const claimDeferredLinkRoute = async (req, res) => {
  try {
    const { platform } = req.body ?? {};
    const result = await claimDeferredLink({ platform, clientIp: req.headers['x-client-ip'] });
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(500).json({ error: 'Server error' });
  }
};
