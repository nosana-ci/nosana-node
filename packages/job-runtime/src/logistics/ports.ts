/**
 * Signs outbound logistics requests ('api' strategies) as the node: the shape
 * of `sdk.authorization.generateHeader`. The sidecar holds no wallet, so its
 * generator asks the node, which signs only the job address.
 */
export interface AuthHeaderGenerator {
  generateHeader(
    message: string,
    options: { includeTime: boolean },
  ): Promise<Headers>;
}
