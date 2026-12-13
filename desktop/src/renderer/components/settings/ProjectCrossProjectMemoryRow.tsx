import React, { useEffect, useState } from "react";
import type { CrossProjectChange, CrossProjectOverview } from "../../../shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SettingRow, ToggleSwitch } from "./SettingsPrimitives";
import { isSameWorkspacePath } from "./project-config-helpers";

export function useCrossProjectMemory() {
  const [data, setData] = useState<CrossProjectOverview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let active = true;
    void getDesktopClient().crossProjectMemoryGet().then(result => {
      if (active) setData(result);
    }).catch(err => { if (active) setError(String(err)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active=false; };
  }, []);
  const run = async (work:()=>Promise<CrossProjectOverview | null>) => {
    setBusy(true);
    setError("");
    try {
      const result = await work();
      if (result) setData(result);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  const change = (patch:CrossProjectChange) => run(()=>getDesktopClient().crossProjectMemoryUpdate(patch));
  return {data,error,busy,run,change};
}

export function ProjectCrossProjectMemoryRow({project,exists}:{project:string;exists:boolean}) {
  const {data,error,busy,change}=useCrossProjectMemory();
  const t=useT(useDesktopStore(s=>s.locale));
  const authorized=data?.authorizedProjects.find(p=>isSameWorkspacePath(p,project));
  return <SettingRow title={t("sx.cross.allow")} description={error || t(data?.enabled?"sx.cross.scope":"sx.cross.inactive")}
    control={<ToggleSwitch checked={!!authorized} label={t("sx.cross.allow")} disabled={busy||!data||(!exists&&!authorized)}
      onChange={next=>void change({project:authorized??project,authorized:next})}/>}/>;
}
