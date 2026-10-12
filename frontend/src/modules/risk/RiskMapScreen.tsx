import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  TextInput,
  TouchableOpacity,
} from 'react-native';
import {
  ShieldCheck,
  AlertTriangle,
  Flame,
  MapPin,
  RotateCw,
  Sun,
  Moon,
  Lightbulb,
  Users,
  CheckCircle2,
  Clock,
  Info,
  Navigation,
  FileText,
  CloudOff,
} from 'lucide-react-native';
import { colors, radii } from '../../theme/tokens';
import { NavBar } from '../../components/ds/NavBar';
import { Chip } from '../../components/ds/Chip';
import { Card } from '../../components/ds/Card';
import { EmptyState } from '../../components/ds/EmptyState';
import { AppButton } from '../../components/ds/AppButton';
import {
  riskApi,
  type RiskCell,
  type RiskZones,
  type RiskPrediction,
  type NearbyIncident,
} from './riskApi';
import {
  RiskBadge,
  RISK_COLORS,
  RISK_THRESHOLDS,
  scoreToCategory,
  scoreToColor,
} from './RiskBadge';
import { RiskHeatMap } from './RiskHeatMap';

type When = 'now' | 'plus3' | 'tonight';
const WHEN_LABEL: Record<When, string> = { now: 'Now', plus3: '+3 hours', tonight: 'Tonight' };

export function whenToDate(when: When, now: Date = new Date()): Date {
  const d = new Date(now);
  if (when === 'plus3') d.setHours(d.getHours() + 3);
  if (when === 'tonight') {
    d.setHours(22, 0, 0, 0);
    if (d.getTime() < now.getTime()) return now;
  }
  return d;
}

export function RiskMapScreen({
  onBack,
  initialLat,
  initialLng,
}: {
  onBack?: () => void;
  initialLat?: number;
  initialLng?: number;
}) {
  const [center, setCenter] = useState<{ lat: number; lng: number } | null>(
    initialLat != null && initialLng != null ? { lat: initialLat, lng: initialLng } : null
  );
  const [selectedCoords, setSelectedCoords] = useState<{ lat: number; lng: number } | null>(
    initialLat != null && initialLng != null ? { lat: initialLat, lng: initialLng } : null
  );
  const [address, setAddress] = useState<string>(
    initialLat != null && initialLng != null
      ? `${initialLat.toFixed(4)}, ${initialLng.toFixed(4)}`
      : 'Detecting location...'
  );
  const [permissionGranted, setPermissionGranted] = useState<boolean>(true);
  const [when, setWhen] = useState<When>('now');
  const [zonesData, setZonesData] = useState<RiskZones | null>(null);
  const [prediction, setPrediction] = useState<RiskPrediction | null>(null);
  const [nearbyIncidents, setNearbyIncidents] = useState<NearbyIncident[]>([]);
  const [selectedCell, setSelectedCell] = useState<RiskCell | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [showIncidents, setShowIncidents] = useState<boolean>(true);

  // Initialize or fetch location
  const fetchLocationAndData = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { locationService } = require('../location/services/locationService');
      const loc = await locationService.getCurrentLocation();

      if (!loc) {
        setPermissionGranted(false);
        setLoading(false);
        setError('Location permission is needed to analyze risk in your area.');
        return;
      }

      setPermissionGranted(true);
      const coords = { lat: loc.coordinates.latitude, lng: loc.coordinates.longitude };
      setCenter(coords);
      setSelectedCoords(coords);
      setAddress(loc.address?.street ? `${loc.address.street}, ${loc.address.city}` : `${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}`);

      // Load zones, prediction, and nearby incidents in parallel
      await loadRiskData(coords, when);
    } catch (err: any) {
      setLoading(false);
      setError(err?.message || 'Could not access location. Please check settings.');
    }
  }, [when]);

  const loadRiskData = async (coords: { lat: number; lng: number }, w: When) => {
    try {
      const evalDate = whenToDate(w);
      const [zonesRes, predRes, incidentsRes] = await Promise.all([
        riskApi.zones(coords.lat, coords.lng, 3.0, evalDate).catch(() => null),
        riskApi.predict(coords.lat, coords.lng, 2.0, evalDate).catch(() => null),
        riskApi.getNearbyIncidents(coords.lat, coords.lng, 3.0, 15).catch(() => []),
      ]);

      setZonesData(zonesRes);
      setPrediction(predRes);
      setNearbyIncidents(incidentsRes);
    } catch {
      setError('Could not load risk prediction. Check connection and try again.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (initialLat != null && initialLng != null) {
      loadRiskData({ lat: initialLat, lng: initialLng }, when);
    } else {
      fetchLocationAndData();
    }
  }, [initialLat, initialLng]);

  const handleRefresh = async () => {
    if (!selectedCoords && !center) {
      fetchLocationAndData();
      return;
    }
    setRefreshing(true);
    const target = selectedCoords || center!;
    await loadRiskData(target, when);
  };

  const handleTimePick = (w: When) => {
    setWhen(w);
    const target = selectedCoords || center;
    if (target) {
      setLoading(true);
      loadRiskData(target, w);
    }
  };

  const handleSelectLocation = async (coords: { lat: number; lng: number }) => {
    setSelectedCoords(coords);
    setSelectedCell(null);
    setAddress(`${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}`);
    setLoading(true);
    await loadRiskData(coords, when);
  };

  const handleSelectCell = (cellId: string) => {
    const cell = zonesData?.cells?.find((c) => c.id === cellId) || null;
    setSelectedCell(cell);
    if (cell) {
      setSelectedCoords({ lat: cell.lat, lng: cell.lng });
    }
  };

  const handleManualSearch = () => {
    const parts = searchQuery.split(',').map((s) => parseFloat(s.trim()));
    if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
      const coords = { lat: parts[0], lng: parts[1] };
      handleSelectLocation(coords);
      setSearchQuery('');
    }
  };

  const cells = useMemo(() => zonesData?.cells ?? [], [zonesData]);
  const activeScore = selectedCell ? selectedCell.score : prediction ? prediction.score : 0;
  const activeCategory = selectedCell ? scoreToCategory(selectedCell.score) : prediction?.category || 'Safe Zone';
  const activeReasons = selectedCell ? selectedCell.reasons : prediction?.reasons || [];
  const confidenceVal = prediction?.confidence ?? (zonesData?.insufficient_data ? 0 : 75);

  return (
    <View style={styles.root}>
      <NavBar title="Risk Zone Prediction" onBack={onBack} />

      {/* 1. LOCATION STATUS BAR & PERMISSION INDICATOR */}
      <View style={styles.locationBar}>
        <View style={styles.locationLeft}>
          <MapPin size={16} color={colors.primary} />
          <Text style={styles.locationText} numberOfLines={1}>
            {address}
          </Text>
        </View>
        <View style={styles.locationRight}>
          <View
            style={[
              styles.permissionDot,
              { backgroundColor: permissionGranted ? colors.success : colors.destructive },
            ]}
          />
          <Text style={styles.permissionText}>
            {permissionGranted ? 'GPS Active' : 'No GPS'}
          </Text>
          <TouchableOpacity
            style={styles.refreshBtn}
            onPress={handleRefresh}
            disabled={refreshing || loading}
            accessibilityLabel="Refresh Risk Prediction"
          >
            <RotateCw size={15} color={colors.primary} />
          </TouchableOpacity>
        </View>
      </View>

      {/* 2. TIME HORIZON FILTER CHIPS */}
      <View style={styles.chipsRow}>
        {(Object.keys(WHEN_LABEL) as When[]).map((w) => (
          <Chip key={w} active={when === w} onPress={() => handleTimePick(w)}>
            {w === 'tonight' ? '🌙 ' : '🕒 '}
            {WHEN_LABEL[w]}
          </Chip>
        ))}
      </View>

      {/* 3. INTERACTIVE LEAFLET HEATMAP */}
      <View style={styles.mapContainer}>
        {center ? (
          <RiskHeatMap
            center={center}
            cells={cells}
            selectedPoint={selectedCoords}
            onSelect={handleSelectCell}
            onSelectLocation={handleSelectLocation}
          />
        ) : null}

        {loading && (
          <View style={styles.mapLoadingOverlay} testID="risk-loading">
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={styles.loadingOverlayText}>Analyzing local safety signals…</Text>
          </View>
        )}

        {error && (
          <View style={styles.mapErrorOverlay}>
            <EmptyState
              title="Risk Map Unavailable"
              body={error}
              action={<AppButton onPress={fetchLocationAndData}>Retry Location</AppButton>}
            />
          </View>
        )}

        {!loading && !error && zonesData?.insufficient_data && (
          <View style={styles.emptyNoticeBanner}>
            <Info size={15} color={colors.warning} />
            <Text style={styles.emptyNoticeText}>
              Limited community safety reports in this area. Caution is still advised.
            </Text>
          </View>
        )}
      </View>

      {/* 4. DETAILS, LEGEND & CONTRIBUTING FACTORS BOTTOM SHEET */}
      <ScrollView
        style={styles.bottomScroll}
        contentContainerStyle={styles.bottomScrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* A. PREDICTION SUMMARY CARD */}
        <Card style={styles.summaryCard}>
          <View style={styles.summaryHeader}>
            <View>
              <Text style={styles.summaryLabel}>AI Risk Assessment</Text>
              <Text style={styles.summaryTitle}>{activeCategory}</Text>
            </View>
            <View style={styles.scoreCircle}>
              <Text
                style={[
                  styles.scoreCircleText,
                  { color: scoreToColor(activeScore) },
                ]}
              >
                {Math.round(activeScore)}
              </Text>
              <Text style={styles.scoreMax}>/100</Text>
            </View>
          </View>

          <View style={styles.badgeAndConfidenceRow}>
            <RiskBadge
              category={activeCategory}
              insufficient={zonesData?.insufficient_data}
            />
            <View style={styles.confidenceWrap}>
              <Text style={styles.confidenceText}>Confidence: {Math.round(confidenceVal)}%</Text>
              <View style={styles.confidenceBarBg}>
                <View
                  style={[
                    styles.confidenceBarFill,
                    {
                      width: `${Math.max(confidenceVal, 5)}%`,
                      backgroundColor: confidenceVal > 60 ? colors.success : colors.warning,
                    },
                  ]}
                />
              </View>
            </View>
          </View>

          <Text style={styles.explanationText}>
            {prediction?.summary ||
              'Based on localized SOS events, reviewed community alerts, and time-of-day multipliers.'}
          </Text>

          {prediction?.data_freshness && (
            <View style={styles.freshnessRow}>
              <Clock size={12} color={colors.mutedForeground} />
              <Text style={styles.freshnessText}>
                {(() => {
                  const d = new Date(prediction.data_freshness);
                  if (!isNaN(d.getTime())) {
                    return `Updated: ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
                  }
                  return `Updated: ${prediction.data_freshness}`;
                })()}
              </Text>
            </View>
          )}
        </Card>

        {/* B. CATEGORY THRESHOLDS LEGEND */}
        <View testID="risk-legend">
          <Card style={styles.legendCard}>
            <Text style={styles.sectionTitle}>Risk Classification Legend</Text>
            <View style={styles.legendGrid}>
            {RISK_THRESHOLDS.map((item) => (
              <View key={item.category} style={styles.legendRowItem}>
                <View style={[styles.legendSwatch, { backgroundColor: item.color }]} />
                <View style={styles.legendTextWrap}>
                  <Text style={styles.legendCategoryName}>{item.category}</Text>
                  <Text style={styles.legendRangeText}>Score {item.range}</Text>
                </View>
              </View>
            ))}
          </View>
        </Card>
      </View>

        {/* C. MAIN FACTORS INFLUENCING PREDICTION */}
        <Card style={styles.factorsCard}>
          <Text style={styles.sectionTitle}>Contributing Factors</Text>
          <View style={styles.factorItem}>
            <Clock size={16} color={colors.primary} />
            <View style={styles.factorTextWrap}>
              <Text style={styles.factorLabel}>Time of Day & Week</Text>
              <Text style={styles.factorValue}>
                {prediction?.factors?.time_of_day?.period || 'Daytime'} (
                x{prediction?.factors?.time_of_day?.multiplier?.toFixed(1) || '1.0'} weight)
              </Text>
            </View>
          </View>

          <View style={styles.factorItem}>
            <Flame size={16} color={colors.emergency} />
            <View style={styles.factorTextWrap}>
              <Text style={styles.factorLabel}>Historical Incidents</Text>
              <Text style={styles.factorValue}>
                {prediction?.signals?.incidents ?? 0} SOS incidents recorded
              </Text>
            </View>
          </View>

          <View style={styles.factorItem}>
            <FileText size={16} color={colors.warning} />
            <View style={styles.factorTextWrap}>
              <Text style={styles.factorLabel}>Community Safety Reports</Text>
              <Text style={styles.factorValue}>
                {prediction?.signals?.reports ?? 0} verified community reports
              </Text>
            </View>
          </View>

          <View style={styles.factorItem}>
            <Lightbulb size={16} color={colors.primary} />
            <View style={styles.factorTextWrap}>
              <Text style={styles.factorLabel}>Street Lighting</Text>
              <Text style={styles.factorValue}>
                {prediction?.factors?.street_lighting?.status || 'No lighting flags'}
              </Text>
            </View>
          </View>

          <View style={styles.factorItem}>
            <Users size={16} color={colors.primary} />
            <View style={styles.factorTextWrap}>
              <Text style={styles.factorLabel}>Population Density Activity</Text>
              <Text style={styles.factorValue}>
                {prediction?.factors?.population_density?.status || 'Moderate activity'}
              </Text>
            </View>
          </View>

          <View style={styles.factorItem}>
            <CloudOff size={16} color={colors.mutedForeground} />
            <View style={styles.factorTextWrap}>
              <Text style={styles.factorLabel}>Weather Conditions</Text>
              <Text style={styles.factorValue}>
                {prediction?.factors?.weather_conditions?.status || 'Station unavailable'}
              </Text>
            </View>
          </View>
        </Card>

        {/* D. NEARBY REPORTED INCIDENTS SECTION */}
        <View style={styles.incidentsSection}>
          <View style={styles.incidentsHeader}>
            <Text style={styles.sectionTitle}>
              Nearby Verified Incidents ({nearbyIncidents.length})
            </Text>
            <TouchableOpacity onPress={() => setShowIncidents(!showIncidents)}>
              <Text style={styles.toggleText}>
                {showIncidents ? 'Collapse' : 'Expand'}
              </Text>
            </TouchableOpacity>
          </View>

          {showIncidents && (
            nearbyIncidents.length > 0 ? (
              nearbyIncidents.map((inc) => (
                <Card key={inc.id} style={styles.incidentCard}>
                  <View style={styles.incidentRow}>
                    <View style={styles.incidentIconWrap}>
                      <AlertTriangle size={16} color={colors.warning} />
                    </View>
                    <View style={styles.incidentInfo}>
                      <Text style={styles.incidentTitle}>{inc.title}</Text>
                      {inc.description ? (
                        <Text style={styles.incidentDesc} numberOfLines={2}>
                          {inc.description}
                        </Text>
                      ) : null}
                      <Text style={styles.incidentMeta}>
                        ~{inc.distance_km} km away • Status: {inc.status}
                      </Text>
                    </View>
                  </View>
                </Card>
              ))
            ) : (
              <Card style={styles.emptyIncidentsCard}>
                <CheckCircle2 size={18} color={colors.success} />
                <Text style={styles.emptyIncidentsText}>
                  No recent community incidents reported within 3 km.
                </Text>
              </Card>
            )
          )}
        </View>

        {/* E. RESPONSIBLE PRESENTATION DISCLAIMER */}
        <View style={styles.disclaimerCard}>
          <Text style={styles.disclaimerTitle}>Safety Disclaimer</Text>
          <Text style={styles.disclaimerText}>
            Risk predictions are statistical estimates based on user-submitted and verified signals.
            They are not personal safety guarantees. Absence of reports in an area does not guarantee safety.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  locationBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.card,
  },
  locationLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 6,
    marginRight: 8,
  },
  locationText: {
    fontSize: 13,
    color: colors.foreground,
    fontWeight: '600',
    flex: 1,
  },
  locationRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  permissionDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  permissionText: {
    fontSize: 11,
    color: colors.mutedForeground,
  },
  refreshBtn: {
    padding: 6,
    marginLeft: 4,
  },
  chipsRow: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: colors.background,
  },
  mapContainer: {
    height: 280,
    backgroundColor: '#0f172a',
    position: 'relative',
  },
  mapLoadingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(15, 23, 42, 0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 10,
  },
  loadingOverlayText: {
    color: colors.foreground,
    fontSize: 13,
    fontWeight: '500',
  },
  mapErrorOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.background,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  emptyNoticeBanner: {
    position: 'absolute',
    top: 10,
    left: 16,
    right: 16,
    backgroundColor: 'rgba(30, 41, 59, 0.92)',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: colors.border,
  },
  emptyNoticeText: {
    color: colors.foreground,
    fontSize: 11,
    flex: 1,
  },
  bottomScroll: {
    flex: 1,
    backgroundColor: colors.background,
  },
  bottomScrollContent: {
    padding: 16,
    gap: 12,
  },
  summaryCard: {
    padding: 16,
    gap: 10,
  },
  summaryHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  summaryLabel: {
    fontSize: 12,
    color: colors.mutedForeground,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  summaryTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.foreground,
    marginTop: 2,
  },
  scoreCircle: {
    flexDirection: 'row',
    alignItems: 'baseline',
    backgroundColor: colors.card,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  scoreCircleText: {
    fontSize: 24,
    fontWeight: '800',
  },
  scoreMax: {
    fontSize: 12,
    color: colors.mutedForeground,
    marginLeft: 2,
  },
  badgeAndConfidenceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginVertical: 4,
  },
  confidenceWrap: {
    alignItems: 'flex-end',
    gap: 4,
  },
  confidenceText: {
    fontSize: 11,
    color: colors.mutedForeground,
    fontWeight: '500',
  },
  confidenceBarBg: {
    width: 80,
    height: 4,
    backgroundColor: colors.border,
    borderRadius: 2,
    overflow: 'hidden',
  },
  confidenceBarFill: {
    height: '100%',
    borderRadius: 2,
  },
  explanationText: {
    fontSize: 13,
    color: colors.foreground,
    lineHeight: 18,
  },
  freshnessRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 2,
  },
  freshnessText: {
    fontSize: 11,
    color: colors.mutedForeground,
  },
  legendCard: {
    padding: 14,
    gap: 8,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.foreground,
  },
  legendGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  legendRowItem: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '48%',
    gap: 6,
  },
  legendSwatch: {
    width: 12,
    height: 12,
    borderRadius: 3,
  },
  legendTextWrap: {
    flex: 1,
  },
  legendCategoryName: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.foreground,
  },
  legendRangeText: {
    fontSize: 10,
    color: colors.mutedForeground,
  },
  factorsCard: {
    padding: 14,
    gap: 10,
  },
  factorItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  factorTextWrap: {
    flex: 1,
  },
  factorLabel: {
    fontSize: 11,
    color: colors.mutedForeground,
  },
  factorValue: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.foreground,
  },
  incidentsSection: {
    gap: 8,
  },
  incidentsHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 2,
  },
  toggleText: {
    fontSize: 12,
    color: colors.primary,
    fontWeight: '600',
  },
  incidentCard: {
    padding: 12,
    marginBottom: 6,
  },
  incidentRow: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'flex-start',
  },
  incidentIconWrap: {
    marginTop: 2,
  },
  incidentInfo: {
    flex: 1,
    gap: 2,
  },
  incidentTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.foreground,
  },
  incidentDesc: {
    fontSize: 12,
    color: colors.mutedForeground,
    lineHeight: 16,
  },
  incidentMeta: {
    fontSize: 11,
    color: colors.mutedForeground,
    marginTop: 2,
  },
  emptyIncidentsCard: {
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.card,
  },
  emptyIncidentsText: {
    fontSize: 12,
    color: colors.mutedForeground,
    flex: 1,
  },
  disclaimerCard: {
    padding: 12,
    borderRadius: radii.md,
    backgroundColor: 'rgba(30, 41, 59, 0.4)',
    borderWidth: 1,
    borderColor: colors.border,
    gap: 4,
    marginTop: 6,
  },
  disclaimerTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.mutedForeground,
    textTransform: 'uppercase',
  },
  disclaimerText: {
    fontSize: 11,
    color: colors.mutedForeground,
    lineHeight: 15,
  },
});
