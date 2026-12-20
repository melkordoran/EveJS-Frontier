import cycle8 from "./windows-retail.3849587.json" with { type: "json" };
import patch from "./windows-retail.3856649.json" with { type: "json" };
import december17 from "./windows-retail.3862672.json" with { type: "json" };
import december19 from "./windows-retail.3869583.json" with { type: "json" };

// Discovery uses only checked-in fingerprints, never a profile found in a
// launcher directory. Unknown clients must satisfy the ordinary map contract.
const profiles = new Map([cycle8, patch, december17, december19].map((profile) => [profile.build, profile]));

export function signedClientForBuild(build) {
  return profiles.get(build);
}
