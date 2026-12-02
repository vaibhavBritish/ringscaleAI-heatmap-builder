'use client'

import { useEffect, useRef, useState, memo } from 'react'
import { setOptions, importLibrary } from '@googlemaps/js-api-loader'
import { useConfig } from '@/hooks/use-config'

let isGoogleMapsInitialized = false

const GoogleMap = memo(function GoogleMap({ 
  center = { lat: 39.8283, lng: -98.5795 }, // USA Center
  zoom = 4, 
  markers = [], 
  onMarkerClick = () => {},
  onMapClick = () => {},
  mapType = 'roadmap',
  showControls = false,
  autoFit = true,
  panToCenter = null // { lat, lng } — force a one-time pan to this coord (ignores autoFit)
}) {
  const mapContainerRef = useRef(null)
  const [map, setMap] = useState(null)
  const [googleRefs, setGoogleRefs] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const { config, loading: configLoading } = useConfig()
  const markersRef = useRef([])
  const boundsSignatureRef = useRef('')
  const panToCenterDoneRef = useRef(null) // tracks the last panToCenter key we acted on

  useEffect(() => {
    // If we have a public key, we can start loading immediately
    const publicKey = process.env.NEXT_PUBLIC_GOOGLE_API_KEY
    const apiKey = publicKey || config?.googleMapsApiKey

    if (!apiKey) {
      if (configLoading) return
      setLoadError("Google Maps configuration missing")
      return
    }

    if (!isGoogleMapsInitialized) {
      setOptions({
        key: apiKey,
        version: 'weekly',
      })
      isGoogleMapsInitialized = true
    }

    const loadLibraries = async () => {
      try {
        const [
          { Map },
          { Marker, Animation },
          { LatLngBounds, SymbolPath }
        ] = await Promise.all([
          importLibrary('maps'),
          importLibrary('marker'),
          importLibrary('core')
        ])
        
        if (!mapContainerRef.current) return

        const gMap = new Map(mapContainerRef.current, {
          center,
          zoom,
          mapTypeId: mapType,
          disableDefaultUI: !showControls,
          zoomControl: showControls,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false,
          styles: [
            {
              "featureType": "all",
              "elementType": "labels.text.fill",
              "stylers": [{ "color": "#0c4bb0" }, { "lightness": "-10" }]
            },
            {
               "featureType": "water",
               "elementType": "geometry",
               "stylers": [{ "color": "#a2daf2" }]
            },
            {
               "featureType": "landscape",
               "elementType": "geometry",
               "stylers": [{ "color": "#e9f1f4" }]
            }
          ]
        })

        gMap.addListener('click', (e) => {
          onMapClick({
            lat: e.latLng.lat(),
            lng: e.latLng.lng()
          })
        })

        setGoogleRefs({ Marker, Animation, SymbolPath, LatLngBounds })
        setMap(gMap)
      } catch (err) {
        console.error("Error loading Google Maps libraries:", err)
        setLoadError(err.message || "Failed to load Google Maps")
      }
    }

    loadLibraries()

    return () => {
      if (markersRef.current instanceof Map) {
        markersRef.current.forEach(m => m.setMap(null))
      }
    }
  }, [config, configLoading])

  useEffect(() => {
    if (!map || !googleRefs) return

    const { Marker, Animation, SymbolPath, LatLngBounds } = googleRefs

    // --- RECONCILIATION LOGIC ---
    // Instead of destroying everything, we update existing markers
    const getMarkerId = (m) => m.id || m.placeId || `temp-${m.latitude}-${m.longitude}`
    
    // Filter out invalid coordinates
    const validMarkers = markers.filter(m => 
      m && typeof m.latitude === 'number' && typeof m.longitude === 'number' &&
      !isNaN(m.latitude) && !isNaN(m.longitude)
    )

    const newMarkerIds = new Set(validMarkers.map(getMarkerId))
    
    // 1. Remove markers that are no longer in the list
    const markersMap = markersRef.current // Map { id => google.maps.Marker }
    if (!(markersMap instanceof Map)) {
      // Initialize if first run or coming from legacy array
      markersRef.current = new Map()
    }
    
    for (const [id, marker] of markersRef.current.entries()) {
      if (!newMarkerIds.has(id)) {
        marker.setMap(null)
        markersRef.current.delete(id)
      }
    }

    // 2. Add or update markers
    validMarkers.forEach((markerData) => {
      const id = getMarkerId(markerData)
      let marker = markersRef.current.get(id)
      
      const hasRank = typeof markerData.rank === 'number'
      const isPin = markerData.id?.startsWith('pin-')
      
      // Determine color based on rank
      let pinColor = '#3b82f6'
      if (markerData.found === false || hasRank && markerData.rank > 20) pinColor = '#94a3b8' // Slate 400
      else if (hasRank) {
        if (markerData.rank <= 3) pinColor = '#22c55e'
        else if (markerData.rank <= 10) pinColor = '#eab308'
        else if (markerData.rank <= 20) pinColor = '#f97316'
      }

      const isSelected = markerData.selected // Usually the target business
      // Grid pin with no result yet (preview, or still waiting on the scan)
      const isPending = isPin && !hasRank && markerData.found == null

      const label = isPending ? null : isSelected ? {
        text: 'B',
        color: '#ffffff',
        fontSize: '11px',
        fontWeight: 'black'
      } : (hasRank && markerData.rank <= 20 ? {
        text: String(markerData.rank),
        color: markerData.rank <= 10 && markerData.rank > 3 ? '#000000' : '#ffffff',
        fontSize: '10px',
        fontWeight: 'bold'
      } : {
        text: 'X',
        color: '#ffffff',
        fontSize: '12px',
        fontWeight: 'black'
      })

      const icon = isPin ? {
        path: SymbolPath.CIRCLE,
        fillColor: pinColor,
        fillOpacity: isPending ? 0.35 : 0.9,
        strokeColor: isPending ? '#3b82f6' : '#ffffff',
        strokeWeight: isPending ? 2 : 1,
        scale: isPending ? 10 : 14
      } : (isSelected ? {
        path: SymbolPath.CIRCLE,
        fillColor: '#ef4444', // Red 500
        fillOpacity: 1,
        strokeColor: '#ffffff',
        strokeWeight: 3,
        scale: 18
      } : {
        path: SymbolPath.CIRCLE,
        fillColor: pinColor, // Dynamic rank-based color
        fillOpacity: 0.9,
        strokeColor: '#ffffff',
        strokeWeight: 2,
        scale: 11
      })

      if (marker) {
        // Update existing marker only when something truly changed.
        const nextMeta = JSON.stringify({
          lat: markerData.latitude,
          lng: markerData.longitude,
          rank: markerData.rank ?? null,
          found: markerData.found ?? null,
          selected: Boolean(markerData.selected),
          title: hasRank ? `Rank: ${markerData.rank}` : (markerData.name || ''),
          pinColor,
          labelText: label?.text || '',
          zIndex: markerData.selected ? 9999 : (hasRank ? 10 : 1),
        })

        if (marker.__meta !== nextMeta) {
          marker.setPosition({ lat: markerData.latitude, lng: markerData.longitude })
          marker.setIcon(icon)
          marker.setLabel(label)
          marker.setTitle(hasRank ? `Rank: ${markerData.rank}` : (markerData.name || ''))
          marker.setZIndex(markerData.selected ? 9999 : (hasRank ? 10 : 1))
          marker.__meta = nextMeta
        }
      } else {
        // Create new marker
        marker = new Marker({
          position: { lat: markerData.latitude, lng: markerData.longitude },
          map,
          title: hasRank ? `Rank: ${markerData.rank}` : (markerData.name || ''),
          animation: (!isPin && !hasRank) ? Animation.DROP : null,
          zIndex: markerData.selected ? 9999 : (hasRank ? 10 : 1),
          label,
          icon
        })
        marker.__meta = JSON.stringify({
          lat: markerData.latitude,
          lng: markerData.longitude,
          rank: markerData.rank ?? null,
          found: markerData.found ?? null,
          selected: Boolean(markerData.selected),
          title: hasRank ? `Rank: ${markerData.rank}` : (markerData.name || ''),
          pinColor,
          labelText: label?.text || '',
          zIndex: markerData.selected ? 9999 : (hasRank ? 10 : 1),
        })

        if (!isPin) {
          marker.addListener('click', () => onMarkerClick(markerData))
        }

        markersRef.current.set(id, marker)
      }
    })

    // Bounds handling:
    // only auto-fit when enabled and coordinates actually change.
    const coordsSignature = validMarkers
      .map((m) => `${m.latitude.toFixed(5)},${m.longitude.toFixed(5)}`)
      .sort()
      .join('|')

    if (autoFit && validMarkers.length > 1 && coordsSignature !== boundsSignatureRef.current) {
      boundsSignatureRef.current = coordsSignature
      const bounds = new LatLngBounds()
      validMarkers.forEach(m => bounds.extend({ lat: m.latitude, lng: m.longitude }))
      map.fitBounds(bounds)
      
      const targetMarker = validMarkers.find(m => m.selected)
      
      const listener = window.google.maps.event.addListener(map, "idle", () => { 
        const currentZoom = map.getZoom()
        // Zoom in 1 level more than fitBounds (capped at 18)
        map.setZoom(Math.min(18, currentZoom + 1))
        
        // Align map to target business
        if (targetMarker) {
          map.panTo({ lat: targetMarker.latitude, lng: targetMarker.longitude })
        }
        
        window.google.maps.event.removeListener(listener)
      })
    } else if (autoFit && validMarkers.length === 1 && coordsSignature !== boundsSignatureRef.current) {
      boundsSignatureRef.current = coordsSignature
      map.panTo({ lat: validMarkers[0].latitude, lng: validMarkers[0].longitude })
      map.setZoom(16)
    }
  }, [map, markers, googleRefs, autoFit])

  // --- panToCenter: force a one-time pan to an explicit coordinate (e.g. during rescan) ---
  useEffect(() => {
    if (!map || !panToCenter) return
    const key = `${panToCenter.lat?.toFixed(5)},${panToCenter.lng?.toFixed(5)}`
    if (panToCenterDoneRef.current === key) return // already panned here
    panToCenterDoneRef.current = key
    map.panTo({ lat: panToCenter.lat, lng: panToCenter.lng })
    map.setZoom(13)
  }, [map, panToCenter])

  useEffect(() => {
    if (map) {
      map.setMapTypeId(mapType)
    }
  }, [map, mapType])

  return (
    <div className="w-full h-full min-h-[400px] rounded-xl overflow-hidden shadow-inner relative bg-slate-100">
      {/* 
        Isolate mapContainerRef inside its own un-conditional wrapper 
        to prevent React removeChild errors when sibling conditional nodes mount/unmount 
      */}
      <div className="absolute inset-0 z-0">
        <div ref={mapContainerRef} className="w-full h-full" />
      </div>
      
      {!map && !loadError ? (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-slate-50/80 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-2">
            <div className="w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin" />
            <p className="text-sm text-slate-500 font-medium">Initializing Map...</p>
          </div>
        </div>
      ) : null}
      
      {loadError ? (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-red-50/90 backdrop-blur-sm p-6 text-center">
          <div className="flex flex-col items-center gap-3 max-w-sm">
            <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center text-red-600">
              <span className="text-xl font-bold">!</span>
            </div>
            <p className="text-sm font-medium text-red-900">{loadError}</p>
            <p className="text-xs text-red-600">Please check your internet connection and API key configuration.</p>
          </div>
        </div>
      ) : null}
    </div>
  )
})

export default GoogleMap
