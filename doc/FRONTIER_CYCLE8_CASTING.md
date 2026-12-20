# Cycle 8 local sandbox on Windows

Use PowerShell 7 from the repository root. Build `3869583` runs a signed,
session-free client on a local development gateway. The older Windows patch
workflow and EVE Online setup wizard do not apply to this profile.

## Prepare the build

Install the [Windows prerequisites](FRONTIER_WINDOWS_SETUP.md#prerequisites)
and use your own matching Stillness installation. Replace the example path
with the directory that contains `start.ini`. The stage copies the resource
cache and verifies the signed client. Allow space for both copies.

```powershell
$Build = 3869583
$SourceRoot = 'C:\path\to\stillness'
npm ci
npm --prefix server ci
npm run frontier:extract -- --client-root "$SourceRoot" --build $Build
npm run frontier:validate -- --snapshot ".\_local\frontier-sde\$Build"
npm run frontier:database -- --snapshot ".\_local\frontier-sde\$Build"
npm run frontier:contracts -- --client-root "$SourceRoot" --build $Build
.\StageFrontierClient.ps1 -Build $Build -SourceRoot $SourceRoot
.\StartFrontierServer.ps1 -Build $Build -InitializeOnly
```

Stop on a failed check. The launchers verify the stage again before play.
Use a throwaway local login at `127.0.0.1`. Keep the development gateway and
chat on loopback. Both use cleartext local connections.

## Choose a save

Start only one server and staged client at a time. The default local world
has Sandbox Dawn and Sandbox Dusk. These commands work without a survey.

```powershell
.\StartFrontierServer.ps1 -Build 3869583 -LocalDevGateway -Background
.\PlayFrontier.ps1 -Build 3869583 -LocalDevGateway -Background
```

Add `-SurveyMap` to the server command for a separate expanded map. It needs
validated observations and charts in `_local\frontier-survey\3869583`.
The importer accepts an existing compatible capture from build `3862672`
after checking both builds' static data and contracts. Run
`npm run frontier:survey:import -- --from 3862672 --build 3869583` only if
you have that capture. Verify with `npm run frontier:survey -- --build 3869583`.
The tested capture adds 60 systems to the two sandbox systems. Measured
positions are preserved. Generated placement is local and approximate.
The browser view is at <http://127.0.0.1:26102/frontier/survey/>.

For a fresh casting pilot on the expanded map, use these commands instead.
They select a separate `casting-sandbox` save and `EveJSCasting3869583`
settings profile. New pilots start aboard the 10-section QA Testbed with
59 modules. Existing survey pilots and their ships remain in `survey-map`.

```powershell
.\StartFrontierServer.ps1 -Build 3869583 -LocalDevGateway -CastingSandbox -LocalGhostProtocol -Background
.\PlayFrontier.ps1 -Build 3869583 -LocalDevGateway -CastingSandbox -Background
```

Omit `-LocalGhostProtocol` for casting alone. To switch saves, exit the
client, run `.\StopFrontier.ps1 -Build 3869583`, and start the desired pair.
Keep each save under `_local\frontier-runtime\3869583`. For backups use a
consistent SQLite snapshot. Avoid copying live WAL or SHM files.

## Cast and recover

Use the onboard Torchlighter or send these commands separately in Local.
Check Keeper's quote before committing. Distances for hops are in metres.

```text
.cast status
.cast hop 1000000
.cast commit
```

Use `.cast abort` during charge or `.cast clear` before committing. For a
system crossing from Dawn try `.cast plot Sandbox Dusk`. A successful cast
spends fuel and capacitor charge and starts a recovery timer. With both
capacitors online and enough generator power, the testbed recovers about
3.69 MJ/s in space. Check `.cast status` before plotting the return.

In the ordinary save, `.cast testbed` creates a separate fitted ship nearby.
Use `.cast board` to switch. The original stays parked where you left it.
Return to that location and approach it before using `.cast return`.

The local model supports the tested onboard mounts, site travel, hops and
system crossings. It approximates stellar gravity, travel time and landing
positions. It does not simulate scatter, idle fuel burn, overcharge, static
casting or deployed lanterns. A distant system may exceed the ship's range.

## Optional GHOST PROTOCOL

The server switch exposes the client's Settings tab. The player chooses
whether to accept the terms, enable external programs and approve each
program's scopes. Local terms acceptance lasts for the current connection.
Check the tab again after signing back in. Use the staged helper's
`list` command to confirm the running pilot and process before pairing.
Keep the pairing keys on the computer. Use **Revoke** in the game to remove
access. Pairing is separate from character progression and hosted accounts.

## Validation

Run `npm run test:frontier-server -- --build 3869583` with the generated
runtime. With the survey present, run
`npm run test:frontier-map -- --build 3869583` for isolated travel, casting
and scene startup tests. The live Windows run reached rendered space,
completed system and site casts, recharged the testbed and returned ship,
module and nearby-object data through a player-approved GHOST connection.
The new pilot's empty skill maps are covered by a wire-format test.
Full skill progression and a live character-sheet recheck remain outstanding.
