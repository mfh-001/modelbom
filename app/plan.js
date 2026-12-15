// Everything is free during the beta. Once billing goes live, Paddle will tell us
// which installations have paid and this will check that instead.
export function isPaid(installation) {
  return true;
}

// Public repos never need a paid plan.
export function canScan(repo, installation) {
  return !repo.private || isPaid(installation);
}
