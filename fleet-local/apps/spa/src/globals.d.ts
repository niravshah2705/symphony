declare global {
  interface Window {
    /** Gateway base URL, written by deploy-spa into the generated /config.js. */
    __API_BASE__?: string;
    /** Fleet control-plane base URL (https://<FLEET_INGRESS_HOSTNAME>), same file. */
    __FLEET_BFF__?: string;
    /** Browser-reachable Langfuse UI, same file. Empty means it is not exposed. */
    __FLEET_LANGFUSE_UI__?: string;
  }
}

export {};
