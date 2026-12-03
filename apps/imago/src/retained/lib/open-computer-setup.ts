export async function openComputerSetup(driveId: string) {
  const setup = `/settings/local-envs/connect?drive=${encodeURIComponent(driveId)}`;
  if (await window.electron?.localBridge?.openSetup(driveId).catch(() => false)) return;
  window.location.assign(setup);
}
