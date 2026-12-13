import { lazy } from "react";

// Both navigation surfaces reuse the same pending module and resolved component.
export const ProjectCreateModal = lazy(() =>
  import("./ProjectCreateModal").then(m => ({ default: m.ProjectCreateModal }))
);
