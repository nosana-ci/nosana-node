import { Response } from "express";

import { state } from "../../../../monitoring/state/NodeState.js";
import { NodeAPIRequest } from "../../types/index.js";
import { pkg } from "../../../../../static/index.js";

export function getNodeInfoRoute(req: NodeAPIRequest<{}>, res: Response) {
  const specs = req.repository?.getNodeSpecs();
  const images = Object.keys(req.repository!.getImagesResources());
  const volumes = Object.keys(req.repository!.getVolumesResources());

  res.status(200).json({
    ...state(req.address!.toString()).getNodeInfo(),
    version: pkg.version,
    info: {
      ...specs,
      version: pkg.version,
    },
    resources: {
      images,
      volumes,
    },
  });
}
