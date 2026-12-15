export function repoTagsContainsImage(
  image: string,
  repoTags: string[] | undefined,
  repoDigests?: string[] | undefined,
): boolean {
  if (image.includes('@')) {
    if (!repoDigests?.length) return false;
    const candidates = buildCandidateImageNames(image);
    return repoDigests.some((digest) => candidates.includes(digest));
  }

  if (!repoTags?.length) return false;

  const imageWithTag = `${image}${!image.includes(':') ? ':latest' : ''}`;
  const candidates = buildCandidateImageNames(imageWithTag);
  return repoTags.some((tag) => candidates.includes(tag));
}

function buildCandidateImageNames(ref: string): string[] {
  return [
    ref,
    `docker.io/${ref}`,
    `docker.io/library/${ref}`,
    `registry.hub.docker.com/${ref}`,
    `registry.hub.docker.com//${ref}`,
    `registry.hub.docker.com/library/${ref}`,
  ];
}
