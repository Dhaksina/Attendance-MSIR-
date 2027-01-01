import React, { useState, useEffect } from 'react';
import { ModalPortal } from '../ui';
import {
  MapPin,
  Navigation,
  Building2,
  Factory,
  Car,
  Home,
  CheckCircle2,
  ExternalLink,
  X,
  RefreshCw,
  AlertCircle,
  ShieldCheck,
} from 'lucide-react';
import { CheckInLocation, LocationType } from '../../types';
import {
  isValidGpsCoordinates,
  previewTenantGeofence,
  resolveTenantOfficeLabel,
  TenantGeofencePreviewInput,
} from '../../utils/geofence';
import { useAuth } from '../../context/AuthContext';

interface LocationMarkingModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (locationData: Partial<CheckInLocation>) => Promise<void> | void;
  initialLocation?: CheckInLocation | null;
  employeeName?: string;
  geofenceEnabled?: boolean;
  fieldWorkAuthorized?: boolean;
  assignedGeofence?: string | null;
  workLocation?: string | null;
  geofencePolicy?: TenantGeofencePreviewInput | null;
  mode?: 'check-in' | 'check-out';
}

export const LocationMarkingModal: React.FC<LocationMarkingModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  initialLocation,
  employeeName = 'Employee',
  geofenceEnabled = true,
  fieldWorkAuthorized = false,
  assignedGeofence = null,
  workLocation = null,
  geofencePolicy = null,
  mode = 'check-in',
}) => {
  const { companyBranding } = useAuth();
  const canUseFieldCategories = geofenceEnabled === false || fieldWorkAuthorized === true;
  const tenantOfficeLabel = resolveTenantOfficeLabel({
    assignedGeofence,
    officeAddress: geofencePolicy?.officeAddress,
    workLocation,
    companyName: companyBranding?.displayName,
  });

  const [locationType, setLocationType] = useState<LocationType>('Office');
  const [selectedPreset, setSelectedPreset] = useState<string>('Office');
  const [customSiteName, setCustomSiteName] = useState<string>('');
  const [notes, setNotes] = useState<string>('');

  // Live GPS coordinates state (never initialized from office fallback or presets)
  const [lat, setLat] = useState<number | null>(null);
  const [lng, setLng] = useState<number | null>(null);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [detectedCity, setDetectedCity] = useState<string>('');
  const [address, setAddress] = useState<string>('Acquiring live GPS location...');
  const [gpsAcquired, setGpsAcquired] = useState<boolean>(false);
  const [gpsError, setGpsError] = useState<string | null>(null);

  const [isLocating, setIsLocating] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>('Waiting for live device GPS...');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Descriptive tenant-neutral site labels only — never override live device GPS coordinates
  const locationPresets = [
    {
      id: 'Office',
      label: tenantOfficeLabel,
      type: 'Office' as LocationType,
      requiresFieldAuth: false,
    },
    {
      id: 'Client On-Site',
      label: 'Client On-Site / Customer Location',
      type: 'Client On-Site' as LocationType,
      requiresFieldAuth: true,
    },
    {
      id: 'Field Work',
      label: 'Field Visit / On-Duty',
      type: 'Field Work' as LocationType,
      requiresFieldAuth: true,
    },
    {
      id: 'Work From Home',
      label: 'Remote / Work From Home',
      type: 'Work From Home' as LocationType,
      requiresFieldAuth: true,
    },
  ];

  // Detect fresh live device GPS without falling back to fake HQ coordinates
  const detectLiveGPS = () => {
    setGpsError(null);
    setSubmitError(null);
    if (typeof window === 'undefined' || !('geolocation' in navigator)) {
      const msg = 'Geolocation is not supported by this browser. Enable GPS to mark attendance.';
      setGpsAcquired(false);
      setLat(null);
      setLng(null);
      setGpsError(msg);
      setStatusMessage(msg);
      return;
    }

    setIsLocating(true);
    setStatusMessage('Querying live satellite/device GPS coordinates...');

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const detectedLat = Number(pos.coords.latitude.toFixed(6));
        const detectedLng = Number(pos.coords.longitude.toFixed(6));
        const detectedAcc = Math.max(1, Math.round(pos.coords.accuracy || 15));

        setLat(detectedLat);
        setLng(detectedLng);
        setAccuracy(detectedAcc);
        setGpsAcquired(true);
        setGpsError(null);
        setAddress(`GPS Position: ${detectedLat.toFixed(5)}° N, ${detectedLng.toFixed(5)}° E`);

        // Optional human-readable reverse geocode
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3500);
          const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=json&lat=${detectedLat}&lon=${detectedLng}&zoom=18&addressdetails=1`,
            { signal: controller.signal }
          );
          clearTimeout(timer);
          if (res.ok) {
            const data = await res.json();
            const addr = data.address || {};
            const place = addr.suburb || addr.neighbourhood || addr.road || addr.industrial || addr.commercial || '';
            const city = addr.city || addr.town || addr.county || '';
            if (city) setDetectedCity(city);
            if (place && city) {
              setAddress(`${place}, ${city}`);
            } else if (place) {
              setAddress(place);
            } else if (data.display_name) {
              const parts = data.display_name.split(',').map((p: string) => p.trim());
              setAddress(parts.slice(0, 3).join(', '));
            }
          }
        } catch {
          // Keep GPS coordinate string cleanly
        }

        setIsLocating(false);
        setStatusMessage('Live GPS location verified');
      },
      (err) => {
        setIsLocating(false);
        setGpsAcquired(false);
        setLat(null);
        setLng(null);
        setAccuracy(null);
        const msg =
          err.code === 1
            ? 'Location permission denied. Allow browser location access and click Re-detect GPS.'
            : 'Unable to acquire live GPS signal. Move to an area with GPS reception and retry.';
        setGpsError(msg);
        setStatusMessage(msg);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  };

  useEffect(() => {
    if (isOpen) {
      setSubmitError(null);
      setGpsError(null);
      setGpsAcquired(false);
      setLat(null);
      setLng(null);
      if (!canUseFieldCategories) {
        setLocationType('Office');
        setSelectedPreset('Office');
      } else if (initialLocation?.locationType) {
        setLocationType(initialLocation.locationType);
      }
      detectLiveGPS();
    }
  }, [isOpen, mode, canUseFieldCategories]);

  const handleSelectCategory = (nextType: LocationType) => {
    if (nextType !== 'Office' && !canUseFieldCategories) {
      setSubmitError(
        'Client On-Site, Field Work, and Remote check-ins require HR Admin field-work authorization.'
      );
      return;
    }
    setSubmitError(null);
    setLocationType(nextType);
    if (nextType === 'Office') {
      setSelectedPreset('Office');
    }
  };

  const handleSelectPreset = (preset: typeof locationPresets[0]) => {
    if (preset.requiresFieldAuth && !canUseFieldCategories) {
      setSubmitError(
        `"${preset.label}" requires field-work authorization. Restricted accounts must punch within the permitted office geofence.`
      );
      return;
    }
    // Preset sets site label & category ONLY — live device GPS coordinates remain untouched
    setSubmitError(null);
    setSelectedPreset(preset.id);
    setLocationType(preset.type);
    setCustomSiteName(preset.label);
  };

  const handleConfirm = async () => {
    setSubmitError(null);
    if (!gpsAcquired || lat === null || lng === null || !isValidGpsCoordinates(lat, lng)) {
      setSubmitError('Valid live device GPS coordinates are required before submitting.');
      return;
    }
    const geo = previewTenantGeofence({ lat, lng, geofencePolicy });
    if (!geo.isValid) {
      setSubmitError('Invalid GPS coordinates detected. Please re-detect GPS.');
      return;
    }
    if (!canUseFieldCategories && locationType !== 'Office') {
      setSubmitError('Unauthorized work category. Only Office punches are permitted for your account.');
      return;
    }
    if (locationType === 'Office' && geo.enforceOfficeGeofence && !geo.hasConfiguredOfficeCoords) {
      setSubmitError(
        'Company office geofence coordinates are not configured. Ask Company Admin to configure Attendance Policy.'
      );
      return;
    }
    if (locationType === 'Office' && geo.enforceOfficeGeofence && !geo.isWithin) {
      setSubmitError(
        `Outside permitted office geofence (${geo.distance}m away, max ${geo.permittedRadius}m).`
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const resolvedAddress = customSiteName ? `${customSiteName} - ${address}` : address;
      const finalLocation: Partial<CheckInLocation> = {
        latitude: lat,
        longitude: lng,
        accuracy: accuracy || 15,
        address: resolvedAddress,
        ...(detectedCity ? { city: detectedCity } : {}),
        locationType,
        siteName: customSiteName || (selectedPreset === 'Office' ? tenantOfficeLabel : selectedPreset),
        notes,
        source: 'GPS (High Accuracy)',
        mapsUrl: `https://www.google.com/maps?q=${lat},${lng}`,
        isWithinGeofence: geo.isWithin,
        ...(geo.distance !== null ? { geofenceDistance: geo.distance } : {}),
        permittedRadius: geo.permittedRadius,
      };

      await onConfirm(finalLocation);
      onClose();
    } catch (err: any) {
      setSubmitError(err?.message || 'Unable to verify punch location with server.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  const hasValidGps = gpsAcquired && lat !== null && lng !== null && isValidGpsCoordinates(lat, lng);
  const liveGeo = hasValidGps ? previewTenantGeofence({ lat, lng, geofencePolicy }) : null;
  const isBlockedByPolicy =
    !hasValidGps ||
    isLocating ||
    (!canUseFieldCategories && locationType !== 'Office') ||
    (locationType === 'Office' && Boolean(liveGeo?.enforceOfficeGeofence) && !liveGeo?.isWithin);

  // OpenStreetMap embed URL ONLY when live GPS is acquired
  const mapEmbedUrl = hasValidGps
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${lng - 0.007}%2C${lat - 0.007}%2C${lng + 0.007}%2C${lat + 0.007}&layer=mapnik&marker=${lat}%2C${lng}`
    : '';

  return (
    <ModalPortal>
    <div className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
      <div className="bg-white rounded-3xl w-full max-w-2xl border border-[#E4EAF1] shadow-soft-2xl overflow-hidden my-4 max-h-[92vh] flex flex-col">
        {/* Modal Header */}
        <div className="bg-[#123B66] p-5 sm:p-6 text-white relative">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-[#F5C542]/20 border border-[#F5C542]/40 flex items-center justify-center text-[#F5C542]">
                <MapPin className="w-5 h-5 animate-bounce" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-[#F5C542] bg-white/10 px-2 py-0.5 rounded-full border border-white/10">
                    {companyBranding?.displayName || 'AtomSI'}
                  </span>
                  <span className="text-xs text-white/70">
                    • {mode === 'check-out' ? 'Check-Out Location' : 'Check-In Location'}
                  </span>
                </div>
                <h3 className="text-lg sm:text-xl font-extrabold text-white mt-0.5">
                  {mode === 'check-out' ? 'Confirm & Mark Check-Out Location' : 'Confirm & Mark Check-In Location'}
                </h3>
              </div>
            </div>

            <button
              onClick={onClose}
              className="p-2 rounded-xl text-white/70 hover:text-white hover:bg-white/10 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <p className="text-xs text-white/80 mt-2">
            {mode === 'check-out'
              ? `Verify where ${employeeName} is checking out from today. Coordinates and site details will be permanently logged.`
              : `Verify where ${employeeName} is punching in from today. Coordinates and site details will be permanently logged.`}
          </p>
        </div>

        {/* Modal Body */}
        <div className="p-5 sm:p-6 space-y-5 overflow-y-auto flex-1">
          {/* Interactive Map Pin Visualizer */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold text-[#172033] flex items-center gap-1.5">
                <Navigation className="w-3.5 h-3.5 text-[#3D78C5]" />
                Interactive Map Pinpoint
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={detectLiveGPS}
                  disabled={isLocating}
                  className="text-xs font-semibold text-[#3D78C5] hover:text-[#123B66] flex items-center gap-1 bg-[#EAF2FB] px-2.5 py-1 rounded-lg transition-colors"
                >
                  <RefreshCw className={`w-3 h-3 ${isLocating ? 'animate-spin' : ''}`} />
                  <span>Re-detect GPS</span>
                </button>
                {hasValidGps && (
                  <a
                    href={`https://www.google.com/maps?q=${lat},${lng}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-semibold text-[#667085] hover:text-[#172033] flex items-center gap-1"
                  >
                    <span>Google Maps</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            </div>

            {/* Embedded Live Map or Required GPS Prompt */}
            <div className="relative w-full h-56 sm:h-64 rounded-2xl overflow-hidden border border-[#E4EAF1] shadow-soft-inner bg-slate-100">
              {hasValidGps ? (
                <>
                  <iframe
                    title="Punch Location Map"
                    src={mapEmbedUrl}
                    className="w-full h-full border-0 pointer-events-auto"
                    loading="lazy"
                  />

                  {/* Floating Pin Overlay Card */}
                  <div className="absolute bottom-2.5 left-2.5 right-2.5 bg-white/95 backdrop-blur-md p-2.5 rounded-xl border border-[#E4EAF1] shadow-soft-md flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-[#172033] truncate flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse flex-shrink-0" />
                        <span className="truncate">{address}</span>
                      </p>
                      <p className="text-[10px] text-[#667085] font-mono mt-0.5">
                        {lat!.toFixed(4)}° N, {lng!.toFixed(4)}° E • Accuracy ±{accuracy || 15}m
                      </p>
                    </div>
                    <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200 whitespace-nowrap">
                      GPS Verified
                    </span>
                  </div>
                </>
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center space-y-2.5 bg-slate-50">
                  <AlertCircle className={`w-8 h-8 ${gpsError ? 'text-red-500' : 'text-[#3D78C5] animate-pulse'}`} />
                  <p className="text-xs font-bold text-[#172033] max-w-md">{statusMessage}</p>
                  <button
                    type="button"
                    onClick={detectLiveGPS}
                    disabled={isLocating}
                    className="px-4 py-1.5 rounded-xl text-xs font-bold text-white bg-[#123B66] hover:bg-[#1a4a7f] disabled:opacity-50"
                  >
                    {isLocating ? 'Detecting GPS...' : 'Retry Live GPS'}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Location Type Selector */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold uppercase tracking-wider text-[#667085] block">
                1. Select Work Location Category
              </label>
              {!canUseFieldCategories && (
                <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full">
                  Field / Remote Categories Locked (Company Policy)
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() => handleSelectCategory('Office')}
                className={`p-3 rounded-2xl border text-left transition-all flex flex-col items-center sm:items-start text-center sm:text-left gap-1.5 ${locationType === 'Office'
                  ? 'border-[#3D78C5] bg-[#EAF2FB] text-[#123B66] shadow-soft-xs ring-2 ring-[#3D78C5]/20'
                  : 'border-[#E4EAF1] bg-white hover:bg-[#F8FAFC] text-[#667085]'
                  }`}
              >
                <Building2 className={`w-5 h-5 ${locationType === 'Office' ? 'text-[#3D78C5]' : 'text-[#667085]'}`} />
                <div className="min-w-0 w-full">
                  <span className="text-xs font-bold block">Office</span>
                  <span className="text-[10px] text-[#667085] block truncate" title={tenantOfficeLabel}>
                    {tenantOfficeLabel}
                  </span>
                </div>
              </button>

              <button
                type="button"
                disabled={!canUseFieldCategories}
                onClick={() => handleSelectCategory('Client On-Site')}
                className={`p-3 rounded-2xl border text-left transition-all flex flex-col items-center sm:items-start text-center sm:text-left gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed ${locationType === 'Client On-Site'
                  ? 'border-[#3D78C5] bg-[#EAF2FB] text-[#123B66] shadow-soft-xs ring-2 ring-[#3D78C5]/20'
                  : 'border-[#E4EAF1] bg-white hover:bg-[#F8FAFC] text-[#667085]'
                  }`}
              >
                <Factory className={`w-5 h-5 ${locationType === 'Client On-Site' ? 'text-[#3D78C5]' : 'text-[#667085]'}`} />
                <div>
                  <span className="text-xs font-bold block">Client Site</span>
                  <span className="text-[10px] text-[#667085] block">
                    {canUseFieldCategories ? 'Customer Site' : 'Auth Required'}
                  </span>
                </div>
              </button>

              <button
                type="button"
                disabled={!canUseFieldCategories}
                onClick={() => handleSelectCategory('Field Work')}
                className={`p-3 rounded-2xl border text-left transition-all flex flex-col items-center sm:items-start text-center sm:text-left gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed ${locationType === 'Field Work'
                  ? 'border-[#3D78C5] bg-[#EAF2FB] text-[#123B66] shadow-soft-xs ring-2 ring-[#3D78C5]/20'
                  : 'border-[#E4EAF1] bg-white hover:bg-[#F8FAFC] text-[#667085]'
                  }`}
              >
                <Car className={`w-5 h-5 ${locationType === 'Field Work' ? 'text-[#3D78C5]' : 'text-[#667085]'}`} />
                <div>
                  <span className="text-xs font-bold block">Field Visit</span>
                  <span className="text-[10px] text-[#667085] block">
                    {canUseFieldCategories ? 'On-Duty Travel' : 'Auth Required'}
                  </span>
                </div>
              </button>

              <button
                type="button"
                disabled={!canUseFieldCategories}
                onClick={() => handleSelectCategory('Work From Home')}
                className={`p-3 rounded-2xl border text-left transition-all flex flex-col items-center sm:items-start text-center sm:text-left gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed ${locationType === 'Work From Home'
                  ? 'border-[#3D78C5] bg-[#EAF2FB] text-[#123B66] shadow-soft-xs ring-2 ring-[#3D78C5]/20'
                  : 'border-[#E4EAF1] bg-white hover:bg-[#F8FAFC] text-[#667085]'
                  }`}
              >
                <Home className={`w-5 h-5 ${locationType === 'Work From Home' ? 'text-[#3D78C5]' : 'text-[#667085]'}`} />
                <div>
                  <span className="text-xs font-bold block">Remote</span>
                  <span className="text-[10px] text-[#667085] block">
                    {canUseFieldCategories ? 'WFH Approved' : 'Auth Required'}
                  </span>
                </div>
              </button>
            </div>
          </div>

          {/* Site Label Presets (labels ONLY; never override GPS coordinates) */}
          <div className="space-y-2">
            <label className="text-xs font-bold uppercase tracking-wider text-[#667085] block">
              2. Site / Client Assignment Label (Live GPS Coordinates Preserved)
            </label>
            <div className="flex flex-wrap gap-2">
              {locationPresets.map((preset) => {
                const locked = preset.requiresFieldAuth && !canUseFieldCategories;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={locked}
                    onClick={() => handleSelectPreset(preset)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed ${selectedPreset === preset.id
                      ? 'bg-[#123B66] text-white border-[#123B66] shadow-soft-xs'
                      : 'bg-[#F8FAFC] text-[#172033] border-[#E4EAF1] hover:bg-[#EAF2FB]'
                      }`}
                  >
                    <MapPin className="w-3.5 h-3.5" />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Custom Site / Bay Details */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="text-xs font-semibold text-[#172033] block mb-1">
                Client / Facility Specific Name
              </label>
              <input
                type="text"
                value={customSiteName}
                onChange={(e) => setCustomSiteName(e.target.value)}
                placeholder="e.g. Main Office / Client Site Building"
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E4EAF1] text-xs text-[#172033] focus:outline-none focus:border-[#3D78C5] bg-[#F8FAFC]"
              />
            </div>

            <div>
              <label className="text-xs font-semibold text-[#172033] block mb-1">
                Punch Note / Job Assignment (Optional)
              </label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g. On-site client deployment / office shift"
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E4EAF1] text-xs text-[#172033] focus:outline-none focus:border-[#3D78C5] bg-[#F8FAFC]"
              />
            </div>
          </div>

          {/* Geofence Compliance Banner */}
          {(() => {
            if (!liveGeo) {
              return (
                <div className="p-3.5 rounded-2xl border border-red-200 bg-red-50 text-red-900 flex items-center gap-2.5 text-xs">
                  <AlertCircle className="w-5 h-5 text-red-600 flex-shrink-0" />
                  <div>
                    <p className="font-bold">Live Device GPS Required</p>
                    <p className="text-[11px]">
                      {gpsError || 'Acquire live browser GPS coordinates before checking in or out.'}
                    </p>
                  </div>
                </div>
              );
            }

            if (canUseFieldCategories && locationType !== 'Office') {
              return (
                <div className="p-3.5 rounded-2xl border border-purple-200 bg-purple-50/80 text-purple-900 flex items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2.5">
                    <ShieldCheck className="w-5 h-5 flex-shrink-0 text-purple-600" />
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-bold">Field-Work / Geofence Policy: Authorized</p>
                        {liveGeo.hasConfiguredOfficeCoords && liveGeo.distance !== null && (
                          <span className="font-mono text-[11px] font-bold text-purple-700">
                            ({liveGeo.distance}m from Office Geofence)
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-purple-800">
                        This employee is authorized for field / client-site check-ins using verified live device GPS.
                      </p>
                    </div>
                  </div>
                  <span className="text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-1 rounded-full whitespace-nowrap bg-purple-100 text-purple-800 border border-purple-300">
                    Field Authorized
                  </span>
                </div>
              );
            }

            if (liveGeo.enforceOfficeGeofence && !liveGeo.hasConfiguredOfficeCoords) {
              return (
                <div className="p-3.5 rounded-2xl border border-red-300 bg-red-50/90 text-red-900 flex items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2.5">
                    <AlertCircle className="w-5 h-5 flex-shrink-0 text-red-600" />
                    <div>
                      <p className="font-bold">Office Geofence Coordinates Unavailable</p>
                      <p className="text-[11px] opacity-90">
                        Ask your Company Admin to configure office geofence coordinates in Attendance Policy.
                      </p>
                    </div>
                  </div>
                  <span className="text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-1 rounded-full whitespace-nowrap bg-red-100 text-red-800">
                    Config Required
                  </span>
                </div>
              );
            }

            if (!liveGeo.hasConfiguredOfficeCoords) {
              return (
                <div className="p-3.5 rounded-2xl border border-slate-200 bg-slate-50 text-slate-800 flex items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2.5">
                    <ShieldCheck className="w-5 h-5 flex-shrink-0 text-slate-600" />
                    <div>
                      <p className="font-bold">Office Geofence Coordinates Unavailable</p>
                      <p className="text-[11px] text-slate-600">
                        Office geofence coordinates are not configured; distance enforcement is disabled by company policy.
                      </p>
                    </div>
                  </div>
                  <span className="text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-1 rounded-full whitespace-nowrap bg-slate-200 text-slate-800">
                    Unconstrained
                  </span>
                </div>
              );
            }

            return (
              <div
                className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-xs ${liveGeo.isWithin
                  ? 'bg-emerald-50/80 border-emerald-200 text-emerald-900'
                  : 'bg-red-50/90 border-red-300 text-red-900'
                  }`}
              >
                <div className="flex items-center gap-2.5">
                  <ShieldCheck
                    className={`w-5 h-5 flex-shrink-0 ${liveGeo.isWithin ? 'text-emerald-600' : 'text-red-600'
                      }`}
                  />
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-bold">
                        {liveGeo.isWithin ? 'Within Office Geofence Perimeter' : 'Outside Permitted Office Geofence'}
                      </p>
                      {liveGeo.distance !== null && (
                        <span className="font-mono text-[11px] font-bold">
                          ({liveGeo.distance}m from Office Geofence)
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] opacity-90">
                      {!liveGeo.enforceOfficeGeofence
                        ? `Office geofence enforcement is disabled by company policy (configured radius: ≤ ${liveGeo.permittedRadius}m).`
                        : liveGeo.isWithin
                          ? `Permitted office radius: ≤ ${liveGeo.permittedRadius}m. Geofence verification passed.`
                          : `Punch blocked: distance is ${liveGeo.distance}m (permitted ≤ ${liveGeo.permittedRadius}m). Move inside office perimeter.`}
                    </p>
                  </div>
                </div>
                <span
                  className={`text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-1 rounded-full whitespace-nowrap ${liveGeo.isWithin
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-red-100 text-red-800'
                    }`}
                >
                  {liveGeo.isWithin ? 'Verified In-Bounds' : 'Out of Range'}
                </span>
              </div>
            );
          })()}

          {submitError && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-xs text-red-700">
              <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />
              <span className="font-semibold">{submitError}</span>
            </div>
          )}
        </div>

        {/* Modal Actions */}
        <div className="p-4 sm:p-5 bg-[#F8FAFC] border-t border-[#E4EAF1] flex items-center justify-end gap-3">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#EAF2FB] hover:text-[#123B66] transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={isSubmitting || isBlockedByPolicy}
            className="px-6 py-2.5 rounded-xl text-xs font-extrabold text-white bg-gradient-to-r from-[#123B66] to-[#1e5894] hover:from-[#194c80] hover:to-[#256bb3] shadow-soft-md hover:shadow-glow-blue transition-all flex items-center gap-2 disabled:opacity-50"
          >
            <CheckCircle2 className="w-4 h-4 text-[#F5C542]" />
            <span>
              {isSubmitting
                ? 'Verifying GPS...'
                : mode === 'check-out'
                  ? 'Confirm & Mark Check Out'
                  : 'Confirm & Mark Check In'}
            </span>
          </button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
};
