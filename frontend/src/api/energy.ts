import { apiClient } from "./client";

// ── Types ──────────────────────────────────────────────────────────────────────

export interface EnergyLatest {
  timestamp: string;
  // AC
  ac_power_mode: string | null;
  ac_operation_mode: string | null;
  ac_current_temp_f: number | null;
  ac_target_temp_f: number | null;
  ac_consumption_w: number;
  ac_fan_speed: string | null;
  // HWH
  hwh_set_point_f: number | null;
  /** null when the water heater did not report a run state. */
  hwh_running: boolean | null;
  /** null when the water heater was not read: never shown as 0 W. */
  hwh_consumption_w: number | null;
  hwh_tank_health: number | null;
  hwh_compressor_health: number | null;
  hwh_todays_energy_kwh: number | null;
  // Solar
  /** null when the inverter was not read: never shown as 0 W. */
  solar_current_power_w: number | null;
  solar_system_status: string | null;
  // Computed
  /** null when a component of the load is unknown. */
  total_consumption_w: number | null;
  /** null when solar or load is unknown. */
  net_balance_w: number | null;
  // Recommendations
  overall_recommendation: string | null;
  recommendation_reason: string | null;
}

/** Each series holds null for an interval with no reading. */
export interface EnergyHistory {
  labels: string[];
  solar: (number | null)[];
  ac: (number | null)[];
  hwh: (number | null)[];
  consumption: (number | null)[];
  net: (number | null)[];
}

export interface EnergyStats {
  /** null when no solar reading exists today. */
  solar_peak_today: number | null;
  total_consumption_avg: number | null;
  savings_status: "SURPLUS" | "DEFICIT" | "UNKNOWN";
}

export interface EnergyDashboardData {
  latest: EnergyLatest | null;
  history: EnergyHistory;
  stats: EnergyStats;
  live: boolean;
  /** "energy-hub" when served from the lab's HVAC dashboard, "postgres" otherwise. */
  source?: "energy-hub" | "postgres";
}

export interface InfluxLatest {
  solar_current_power_w: number | null;
  ac_current_temp_c: number | null;
  ac_target_temp_c: number | null;
  ac_consumption_w: number | null;
  hwh_set_point_c: number | null;
  hwh_consumption_w: number | null;
  net_balance_w: number | null;
}

export interface InfluxHistory {
  labels: string[];
  solar: number[];
  net: number[];
  hvac: number[];
  hwh: number[];
}

export interface InfluxLiveData {
  latest: InfluxLatest | null;
  history: InfluxHistory;
  live: boolean;
}

// ── API ────────────────────────────────────────────────────────────────────────

export const energyApi = {
  getDashboard: async (hours = 24): Promise<EnergyDashboardData> => {
    const { data } = await apiClient.get<EnergyDashboardData>("/energy/dashboard", {
      params: { hours },
    });
    return data;
  },

  getGrafanaLive: async (): Promise<InfluxLiveData> => {
    const { data } = await apiClient.get<InfluxLiveData>("/energy/grafana-live");
    return data;
  },
};
