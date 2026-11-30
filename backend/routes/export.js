// Export Routes - GeoPackage and Excel Data Export
// Allows users to export spatial data within a bounding box or radius

const express = require('express');
const axios = require('axios');
const ExcelJS = require('exceljs');
const { Readable } = require('stream');

module.exports = function(pool) {
  const router = express.Router();

  // ============================================================================
  // HELPER FUNCTIONS
  // ============================================================================

  // Parse area from request
  function parseArea(areaData) {
    if (areaData.type === 'bbox') {
      return {
        type: 'bbox',
        north: areaData.north,
        south: areaData.south,
        east: areaData.east,
        west: areaData.west
      };
    } else if (areaData.type === 'line_buffer') {
      // New approach: buffer the line geometry
      if (!areaData.coordinates || !Array.isArray(areaData.coordinates) || !areaData.radius_km) {
        throw new Error('Line buffer mode requires coordinates array and radius_km');
      }
      return {
        type: 'line_buffer',
        coordinates: areaData.coordinates, // Array of [lon, lat] pairs in WGS84
        radius_km: parseFloat(areaData.radius_km)
      };
    } else if (areaData.type === 'radius') {
      if (!areaData.project_id || !areaData.radius_km) {
        throw new Error('Radius mode requires project_id and radius_km');
      }
      return {
        type: 'radius',
        project_id: areaData.project_id, // Keep as string/UUID
        radius_km: parseFloat(areaData.radius_km)
      };
    }
    throw new Error('Invalid area type');
  }

  // Convert line geometry with buffer to bbox
  async function lineBufferToBbox(coordinates, radius_km) {
    if (!coordinates || coordinates.length === 0) {
      throw new Error('No coordinates provided for buffering');
    }

    // Find min/max bounds from all coordinates
    let minLat = coordinates[0][1];
    let maxLat = coordinates[0][1];
    let minLon = coordinates[0][0];
    let maxLon = coordinates[0][0];

    for (const [lon, lat] of coordinates) {
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
      minLon = Math.min(minLon, lon);
      maxLon = Math.max(maxLon, lon);
    }

    console.log('[lineBufferToBbox] Line extent - Lat:', { min: minLat, max: maxLat }, 'Lon:', { min: minLon, max: maxLon });
    console.log('[lineBufferToBbox] Line has', coordinates.length, 'coordinates');

    // Calculate buffer distance in degrees (approximate)
    // 1 degree latitude ≈ 111.32 km
    const latBuffer = (radius_km / 111.32);
    
    // Calculate average latitude for more accurate longitude buffer
    const avgLat = (minLat + maxLat) / 2;
    const lonBuffer = (radius_km / (111.32 * Math.cos(avgLat * Math.PI / 180)));

    const bbox = {
      north: maxLat + latBuffer,
      south: minLat - latBuffer,
      east: maxLon + lonBuffer,
      west: minLon - lonBuffer
    };

    console.log('[lineBufferToBbox] Calculated bbox with', radius_km, 'km buffer:', bbox);
    console.log('[lineBufferToBbox] Buffer in degrees - Lat:', latBuffer, 'Lon:', lonBuffer);

    return bbox;
  }

  // Convert radius to bbox (deprecated - kept for backwards compatibility)
  async function radiusToBbox(project_id, radius_km) {
    const result = await pool.query(
      'SELECT latitude, longitude FROM tdot_projects WHERE project_id = $1',
      [project_id]
    );
    
    if (result.rows.length === 0) {
      throw new Error('Project not found');
    }

    const lat = parseFloat(result.rows[0].latitude);
    const lon = parseFloat(result.rows[0].longitude);
    const latDelta = (radius_km / 111.32) * 1.2; // 1 degree latitude ≈ 111.32 km
    const lonDelta = (radius_km / (111.32 * Math.cos(lat * Math.PI / 180))) * 1.2;

    return {
      north: lat + latDelta,
      south: lat - latDelta,
      east: lon + lonDelta,
      west: lon - lonDelta
    };
  }

  // ============================================================================
  // SPATIAL QUERY FUNCTIONS
  // ============================================================================

  async function queryEbirdLocations(bbox) {
    const result = await pool.query(
      `SELECT location_id, location_name, latitude, longitude,
              observation_count, unique_species_count,
              first_observation_date, last_observation_date
       FROM ebird_locations
       WHERE latitude >= $1 AND latitude <= $2
         AND longitude >= $3 AND longitude <= $4`,
      [bbox.south, bbox.north, bbox.west, bbox.east]
    );
    return result.rows;
  }

  async function queryEbirdObservations(locationIds) {
    if (locationIds.length === 0) return [];
    
    const placeholders = locationIds.map((_, i) => `$${i + 1}`).join(',');
    const result = await pool.query(
      `SELECT observation_id, location_id, ebird_id, species_code,
              common_name, scientific_name, observation_date,
              observation_count, is_protected, is_validated, data_quality_flag
       FROM ebird_observations_new
       WHERE location_id IN (${placeholders})`,
      locationIds
    );
    return result.rows;
  }

  async function queryWaterQualityStations(bbox) {
    console.log(`[Export] Querying water quality stations with bbox:`, {
      north: bbox.north, south: bbox.south, east: bbox.east, west: bbox.west
    });
    
    const result = await pool.query(
      `SELECT station_id, monitoring_location_identifier,
              monitoring_location_name, organization_name,
              latitude, longitude, monitoring_location_type,
              huc_code, drainage_area_square_miles
       FROM water_quality_stations
       WHERE latitude >= $1 AND latitude <= $2
         AND longitude >= $3 AND longitude <= $4`,
      [bbox.south, bbox.north, bbox.west, bbox.east]
    );
    
    console.log(`[Export] Found ${result.rows.length} water quality stations`);
    if (result.rows.length > 0) {
      console.log(`[Export] Sample station:`, result.rows[0]);
    }
    return result.rows;
  }

  async function queryWaterQualityResults(monitoringLocationIds) {
    console.log(`[Export] Starting queryWaterQualityResults with ${monitoringLocationIds.length} monitoring location IDs`);
    console.log(`[Export] Monitoring location IDs:`, monitoringLocationIds.slice(0, 5)); // Log first 5
    
    if (monitoringLocationIds.length === 0) {
      console.log(`[Export] No monitoring location IDs provided, returning empty results`);
      return [];
    }
    
    const allResults = [];
    
    // Helper function to parse CSV line respecting quoted fields
    function parseCSVLine(line) {
      const result = [];
      let current = '';
      let inQuotes = false;
      
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        const nextChar = line[i + 1];
        
        if (char === '"') {
          if (inQuotes && nextChar === '"') {
            // Escaped quote
            current += '"';
            i++; // Skip next quote
          } else {
            // Toggle quote state
            inQuotes = !inQuotes;
          }
        } else if (char === ',' && !inQuotes) {
          // Field separator
          result.push(current.trim().replace(/^"|"$/g, ''));
          current = '';
        } else {
          current += char;
        }
      }
      
      // Add last field
      result.push(current.trim().replace(/^"|"$/g, ''));
      return result;
    }
    
    // Fetch water quality results for each monitoring location from EPA WQP API
    // Process sequentially to avoid overwhelming the EPA API
    for (const monitoringLocationId of monitoringLocationIds) {
      try {
        console.log(`[Export] Fetching EPA results for monitoring location: "${monitoringLocationId}"`);
        
        const response = await axios.get('https://waterqualitydata.us/data/Result/search', {
          params: {
            siteid: monitoringLocationId,
            mimeType: 'csv',
            zip: 'no'
          },
          headers: {
            'User-Agent': 'TDOT-Environmental-Viewer/1.0'
          },
          timeout: 15000
        });

        console.log(`[Export] EPA API response status: ${response.status}, data length: ${response.data.length}`);

        // Parse CSV response
        const lines = response.data.split('\n');
        console.log(`[Export] CSV response has ${lines.length} lines`);
        
        if (lines.length < 2) {
          console.log(`[Export] No results for monitoring location ${monitoringLocationId}`);
          continue;
        }

        const headerLine = lines[0];
        const headers = parseCSVLine(headerLine);
        console.log(`[Export] CSV headers: ${headers.length} columns - ${headers.slice(0, 5).join(', ')}...`);
        
        // Parse up to 100 results per station
        let resultCount = 0;
        for (let i = 1; i < lines.length && resultCount < 100; i++) {
          const line = lines[i].trim();
          if (!line) continue;

          const values = parseCSVLine(line);
          const row = {};
          headers.forEach((header, idx) => {
            row[header] = values[idx] || '';
          });

          // Only include results with actual measured values
          if (row['ResultMeasureValue']) {
            allResults.push({
              monitoring_location_id: monitoringLocationId,
              activity_id: row['ActivityIdentifier'] || '',
              date: row['ActivityStartDate'] || '',
              parameter: row['CharacteristicName'] || '',
              result_value: row['ResultMeasureValue'] || '',
              units: row['ResultMeasure.MeasureUnitCode'] || row['ResultMeasureUnit'] || '',
              status: row['ResultStatusIdentifier'] || 'Final',
              media: row['ActivityMediaName'] || ''
            });
            resultCount++;
          }
        }
        
        console.log(`[Export] Retrieved ${resultCount} results for monitoring location ${monitoringLocationId}`);
      } catch (error) {
        console.error(`[Export] Error fetching water quality results for location ${monitoringLocationId}:`, error.message);
        // Continue with next station if one fails
      }
    }
    
    console.log(`[Export] Total water quality results collected: ${allResults.length}`);
    
    // Sort all results by date (most recent first)
    allResults.sort((a, b) => {
      const dateA = new Date(a.date || 0);
      const dateB = new Date(b.date || 0);
      return dateB - dateA;
    });
    
    return allResults;
  }

  async function queryINaturalist(bbox) {
    try {
      // Calculate center and radius from bbox
      const lat = (bbox.north + bbox.south) / 2;
      const lon = (bbox.east + bbox.west) / 2;
      const latDelta = bbox.north - bbox.south;
      const radius = (latDelta / 2) * 111.32; // km

      const params = {
        lat: lat,
        lng: lon,
        radius: Math.round(radius),
        per_page: 100,
        order: 'desc',
        order_by: 'created_at'
      };

      const response = await axios.get('https://api.inaturalist.org/v1/observations', { params });
      
      if (response.data && response.data.results) {
        return response.data.results.map(obs => {
          // iNaturalist returns location as "lat,lng" string
          let latitude = null;
          let longitude = null;
          if (obs.location) {
            const parts = obs.location.split(',');
            latitude = parseFloat(parts[0]);
            longitude = parseFloat(parts[1]);
          }
          return {
            id: obs.id,
            common_name: obs.taxon?.preferred_common_name || 'Unknown',
            scientific_name: obs.taxon?.name || 'Unknown',
            observation_date: obs.observed_on,
            quality_grade: obs.quality_grade,
            photo_url: obs.photos?.[0]?.medium_url || null,
            latitude,
            longitude,
            user_login: obs.user?.login,
            data_source: 'iNaturalist'
          };
        });
      }
      return [];
    } catch (error) {
      console.error('Error querying iNaturalist:', error);
      return [];
    }
  }

  async function queryHUC12(bbox) {
    try {
      // Query TDEC HUC12 MapServer REST service
      const tdecUrl = 'https://tdeconline.tn.gov/arcgis/rest/services/HUC12/MapServer/0/query';
      
      const params = {
        geometry: JSON.stringify({
          xmin: bbox.west,
          ymin: bbox.south,
          xmax: bbox.east,
          ymax: bbox.north
        }),
        geometryType: 'esriGeometryEnvelope',
        spatialRel: 'esriSpatialRelIntersects',
        inSR: JSON.stringify({ wkid: 4326 }),
        outSR: JSON.stringify({ wkid: 4326 }),
        f: 'geojson',
        returnGeometry: 'true',
        outFields: '*'
      };

      const response = await axios.get(tdecUrl, { 
        params, 
        timeout: 10000,
        headers: {
          'Referer': 'https://tdeconline.tn.gov/arcgis/apps/webappviewer/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      
      if (response.data.features) {
        return response.data.features.map(feature => ({
          huc12: feature.properties?.HUC_12 || 'N/A',
          huc10: feature.properties?.HUC_10 || 'N/A',
          huc8: feature.properties?.HUC_8 || 'N/A',
          name: feature.properties?.HU_12_NAME || 'Unnamed Watershed',
          area_acres: feature.properties?.ACRES,
          downstream_huc12: feature.properties?.HU_12_DS,
          states: feature.properties?.STATES,
          geometry: feature.geometry,  // Include GeoJSON geometry
          data_source: 'TDEC HUC12'
        }));
      }
      return [];
    } catch (error) {
      console.error('Error querying HUC-12:', error.message);
      return [];
    }
  }

  async function queryFloodZones(bbox) {
    try {
      // Query FEMA NFHL REST service for flood hazard zones
      // Layer 28 contains the main flood hazard zone polygons
      const femaUrl = 'https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query';
      
      const params = {
        geometry: JSON.stringify({
          xmin: parseFloat(bbox.west),
          ymin: parseFloat(bbox.south),
          xmax: parseFloat(bbox.east),
          ymax: parseFloat(bbox.north)
        }),
        geometryType: 'esriGeometryEnvelope',
        spatialRel: 'esriSpatialRelIntersects',
        inSR: JSON.stringify({ wkid: 4326 }),
        outSR: JSON.stringify({ wkid: 4326 }),
        outFields: '*',
        f: 'geojson',
        returnGeometry: 'true'
      };

      const response = await axios.get(femaUrl, { 
        params, 
        timeout: 10000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      
      if (response.data.features) {
        return response.data.features.map(feature => ({
          objectid: feature.properties?.OBJECTID,
          flood_zone: feature.properties?.FLD_ZONE || 'X',
          base_flood_elevation: feature.properties?.BFE || null,
          zone_subtype: feature.properties?.ZONE_SUBTY || '',
          sfha: feature.properties?.SFHA_TF || 'N',
          coastal_barrier: feature.properties?.CSTL_BARR_TF || 'N',
          firm_date: feature.properties?.FIRM_DATE || '',
          geometry: feature.geometry,  // Include GeoJSON geometry
          data_source: 'FEMA NFHL - Flood Hazard Zones'
        }));
      }
      return [];
    } catch (error) {
      console.error('Error querying flood zones:', error.message);
      return [];
    }
  }

  async function queryClimateStations(bbox) {
    const result = await pool.query(
      `SELECT DISTINCT ws.id as station_id, ws.station_id as ghcnd_id,
              ws.station_name, ws.latitude, ws.longitude, ws.elevation_m
       FROM weather_stations ws
       WHERE ws.latitude >= $1 AND ws.latitude <= $2
         AND ws.longitude >= $3 AND ws.longitude <= $4`,
      [bbox.south, bbox.north, bbox.west, bbox.east]
    );
    return result.rows;
  }

  async function queryClimateNormals(stationIds) {
    if (stationIds.length === 0) return [];
    
    const placeholders = stationIds.map((_, i) => `$${i + 1}`).join(',');
    const result = await pool.query(
      `SELECT station_id, month, avg_temp_f, max_temp_f, min_temp_f,
              avg_precip_in, avg_snowfall_in
       FROM climate_monthly_normals
       WHERE station_id IN (${placeholders})`,
      stationIds
    );
    return result.rows;
  }

  // ============================================================================
  // EXPORT FORMATS
  // ============================================================================

  async function generateExcel(data, bbox) {
    const workbook = new ExcelJS.Workbook();

    // Metadata sheet
    const metaSheet = workbook.addWorksheet('Metadata');
    metaSheet.addRow(['Export Information']);
    metaSheet.addRow(['Timestamp', new Date().toISOString()]);
    metaSheet.addRow(['Area', `N:${bbox.north.toFixed(4)}, S:${bbox.south.toFixed(4)}, E:${bbox.east.toFixed(4)}, W:${bbox.west.toFixed(4)}`]);
    
    // Summary of what was exported
    metaSheet.addRow(['']);
    metaSheet.addRow(['Datasets Exported:']);
    if (data.ebirdLocations && data.ebirdLocations.length > 0) {
      metaSheet.addRow([`  eBird Locations: ${data.ebirdLocations.length} records`]);
    }
    if (data.ebirdObservations && data.ebirdObservations.length > 0) {
      metaSheet.addRow([`  eBird Observations: ${data.ebirdObservations.length} records`]);
    }
    if (data.waterQualityStations && data.waterQualityStations.length > 0) {
      metaSheet.addRow([`  Water Quality Stations: ${data.waterQualityStations.length} records`]);
    }
    if (data.waterQualityResults && data.waterQualityResults.length > 0) {
      metaSheet.addRow([`  Water Quality Results: ${data.waterQualityResults.length} records`]);
    }
    if (data.climateStations && data.climateStations.length > 0) {
      metaSheet.addRow([`  Climate Stations: ${data.climateStations.length} records`]);
    }
    if (data.climateNormals && data.climateNormals.length > 0) {
      metaSheet.addRow([`  Climate Normals: ${data.climateNormals.length} records`]);
    }
    if (data.inaturalist && data.inaturalist.length > 0) {
      metaSheet.addRow([`  iNaturalist Observations: ${data.inaturalist.length} records`]);
    }
    if (data.huc12 && data.huc12.length > 0) {
      metaSheet.addRow([`  HUC-12 Watersheds: ${data.huc12.length} records`]);
    }
    if (data.floodZones && data.floodZones.length > 0) {
      metaSheet.addRow([`  Flood Zones: ${data.floodZones.length} records`]);
    }
    
    metaSheet.addRow(['']);
    metaSheet.addRow(['Notes:']);
    metaSheet.addRow(['HUC-12 Watersheds queried from TDEC REST API']);
    metaSheet.addRow(['Flood Zones queried from FEMA NFHL REST API']);
    metaSheet.addRow(['Water Quality Results fetched from EPA Water Quality Portal (WQP)']);
    metaSheet.addRow(['Results are sorted by date (most recent first) and limited to 100 per station']);
    metaSheet.addRow(['Projects are display-only and fetched from ArcGIS REST service (not included in export)']);

    // eBird
    if (data.ebirdLocations && data.ebirdLocations.length > 0) {
      const sheet = workbook.addWorksheet('eBird_Locations');
      const headers = Object.keys(data.ebirdLocations[0]);
      sheet.addRow(headers);
      data.ebirdLocations.forEach(row => sheet.addRow(Object.values(row)));
    }

    if (data.ebirdObservations && data.ebirdObservations.length > 0) {
      const sheet = workbook.addWorksheet('eBird_Observations');
      const headers = Object.keys(data.ebirdObservations[0]);
      sheet.addRow(headers);
      data.ebirdObservations.forEach(row => sheet.addRow(Object.values(row)));
    }

    // Water Quality
    if (data.waterQualityStations && data.waterQualityStations.length > 0) {
      const sheet = workbook.addWorksheet('Water_Quality_Stations');
      const headers = Object.keys(data.waterQualityStations[0]);
      sheet.addRow(headers);
      data.waterQualityStations.forEach(row => sheet.addRow(Object.values(row)));
    }

    if (data.waterQualityResults && data.waterQualityResults.length > 0) {
      const sheet = workbook.addWorksheet('Water_Quality_Results');
      const headers = Object.keys(data.waterQualityResults[0]);
      sheet.addRow(headers);
      data.waterQualityResults.forEach(row => sheet.addRow(Object.values(row)));
    }

    // Climate
    if (data.climateStations && data.climateStations.length > 0) {
      const sheet = workbook.addWorksheet('Climate_Stations');
      const headers = Object.keys(data.climateStations[0]);
      sheet.addRow(headers);
      data.climateStations.forEach(row => sheet.addRow(Object.values(row)));
    }

    if (data.climateNormals && data.climateNormals.length > 0) {
      const sheet = workbook.addWorksheet('Climate_Normals');
      const headers = Object.keys(data.climateNormals[0]);
      sheet.addRow(headers);
      data.climateNormals.forEach(row => sheet.addRow(Object.values(row)));
    }

    // iNaturalist
    if (data.inaturalist && data.inaturalist.length > 0) {
      const sheet = workbook.addWorksheet('iNaturalist');
      const headers = Object.keys(data.inaturalist[0]);
      sheet.addRow(headers);
      data.inaturalist.forEach(row => sheet.addRow(Object.values(row)));
    }

    // HUC-12 Watersheds
    if (data.huc12 && data.huc12.length > 0) {
      const sheet = workbook.addWorksheet('HUC12');
      const excelRows = data.huc12.map(({ geometry, ...rest }) => rest);
      const headers = Object.keys(excelRows[0]);
      sheet.addRow(headers);
      excelRows.forEach(row => sheet.addRow(Object.values(row)));
    }

    // Flood Zones
    if (data.floodZones && data.floodZones.length > 0) {
      const sheet = workbook.addWorksheet('Flood_Zones');
      const excelRows = data.floodZones.map(({ geometry, ...rest }) => rest);
      const headers = Object.keys(excelRows[0]);
      sheet.addRow(headers);
      excelRows.forEach(row => sheet.addRow(Object.values(row)));
    }

    return await workbook.xlsx.writeBuffer();
  }

  // ============================================================================
  // GEOPACKAGE GENERATION - SQLite with Spatial Data
  // ============================================================================

  async function generateGeoJSON(data, bbox) {
    const archiver = require('archiver');
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const { PassThrough } = require('stream');

    console.log('[GeoJSON] Generating GeoJSON export with individual layer files...');
    console.log('[GeoJSON] Data summary:', {
      waterQualityStations: data.waterQualityStations?.length || 0,
      ebirdLocations: data.ebirdLocations?.length || 0,
      climateStations: data.climateStations?.length || 0,
      inaturalist: data.inaturalist?.length || 0,
      huc12: data.huc12?.length || 0,
      floodZones: data.floodZones?.length || 0
    });

    // Helper function to recursively convert string coordinates to numbers
    function normalizeGeometryCoordinates(geometry) {
      if (!geometry) return null;
      
      const coords = JSON.parse(JSON.stringify(geometry.coordinates)); // Deep clone
      
      function convertCoordinates(coord) {
        if (typeof coord === 'string') {
          return parseFloat(coord);
        } else if (Array.isArray(coord)) {
          return coord.map(convertCoordinates);
        }
        return coord;
      }
      
      return {
        type: geometry.type,
        coordinates: convertCoordinates(coords)
      };
    }

    // Helper function to create a FeatureCollection
    function createFeatureCollection(features) {
      return {
        type: 'FeatureCollection',
        crs: {
          type: 'name',
          properties: {
            name: 'EPSG:4326'
          }
        },
        bbox: [bbox.west, bbox.south, bbox.east, bbox.north],
        features: features
      };
    }

    try {
      // Create temporary directory for files
      const tmpDir = os.tmpdir();
      const exportDir = path.join(tmpDir, `export_${Date.now()}`);
      if (!fs.existsSync(exportDir)) {
        fs.mkdirSync(exportDir, { recursive: true });
      }

      // Create individual GeoJSON files

      // 1. Water Quality Stations
      if (data.waterQualityStations && data.waterQualityStations.length > 0) {
        console.log('[GeoJSON] Processing water quality stations:', data.waterQualityStations.length);
        const features = [];
        data.waterQualityStations.forEach(station => {
          const lon = parseFloat(station.longitude);
          const lat = parseFloat(station.latitude);
          
          if (!isNaN(lon) && !isNaN(lat)) {
            features.push({
              type: 'Feature',
              geometry: {
                type: 'Point',
                coordinates: [lon, lat]
              },
              properties: {
                station_id: station.station_id,
                monitoring_location_identifier: station.monitoring_location_identifier,
                monitoring_location_name: station.monitoring_location_name,
                organization_name: station.organization_name,
                monitoring_location_type: station.monitoring_location_type,
                huc_code: station.huc_code,
                drainage_area_square_miles: station.drainage_area_square_miles
              }
            });
          }
        });

        const geojson = createFeatureCollection(features);
        fs.writeFileSync(
          path.join(exportDir, '01_water_quality_stations.geojson'),
          JSON.stringify(geojson, null, 2)
        );
        console.log('[GeoJSON] Created 01_water_quality_stations.geojson');
      }

      // 2. eBird Locations
      if (data.ebirdLocations && data.ebirdLocations.length > 0) {
        console.log('[GeoJSON] Processing eBird locations:', data.ebirdLocations.length);
        const features = [];
        data.ebirdLocations.forEach(location => {
          const lon = parseFloat(location.longitude);
          const lat = parseFloat(location.latitude);
          
          if (!isNaN(lon) && !isNaN(lat)) {
            features.push({
              type: 'Feature',
              geometry: {
                type: 'Point',
                coordinates: [lon, lat]
              },
              properties: {
                location_id: location.location_id,
                location_name: location.location_name,
                country_code: location.country_code,
                subnational1_code: location.subnational1_code,
                subnational2_code: location.subnational2_code,
                elevation_m: location.elevation_m,
                observation_count: location.observation_count,
                first_observation_date: location.first_observation_date,
                last_observation_date: location.last_observation_date
              }
            });
          }
        });

        const geojson = createFeatureCollection(features);
        fs.writeFileSync(
          path.join(exportDir, '02_ebird_locations.geojson'),
          JSON.stringify(geojson, null, 2)
        );
        console.log('[GeoJSON] Created 02_ebird_locations.geojson');
      }

      // 3. Climate Stations
      if (data.climateStations && data.climateStations.length > 0) {
        console.log('[GeoJSON] Processing climate stations:', data.climateStations.length);
        const features = [];
        data.climateStations.forEach(station => {
          const lon = parseFloat(station.longitude);
          const lat = parseFloat(station.latitude);
          
          if (!isNaN(lon) && !isNaN(lat)) {
            features.push({
              type: 'Feature',
              geometry: {
                type: 'Point',
                coordinates: [lon, lat]
              },
              properties: {
                station_id: station.station_id,
                station_name: station.station_name,
                state: station.state,
                elevation_ft: station.elevation_ft
              }
            });
          }
        });

        const geojson = createFeatureCollection(features);
        fs.writeFileSync(
          path.join(exportDir, '03_climate_stations.geojson'),
          JSON.stringify(geojson, null, 2)
        );
        console.log('[GeoJSON] Created 03_climate_stations.geojson');
      }

      // 4. iNaturalist Observations
      if (data.inaturalist && data.inaturalist.length > 0) {
        console.log('[GeoJSON] Processing iNaturalist observations:', data.inaturalist.length);
        const features = [];
        data.inaturalist.forEach(obs => {
          const lon = parseFloat(obs.longitude);
          const lat = parseFloat(obs.latitude);
          
          if (!isNaN(lon) && !isNaN(lat)) {
            features.push({
              type: 'Feature',
              geometry: {
                type: 'Point',
                coordinates: [lon, lat]
              },
              properties: {
                id: obs.id,
                common_name: obs.common_name,
                scientific_name: obs.scientific_name,
                observation_date: obs.observation_date,
                quality_grade: obs.quality_grade,
                user_login: obs.user_login
              }
            });
          }
        });

        const geojson = createFeatureCollection(features);
        fs.writeFileSync(
          path.join(exportDir, '04_inaturalist_observations.geojson'),
          JSON.stringify(geojson, null, 2)
        );
        console.log('[GeoJSON] Created 04_inaturalist_observations.geojson');
      }

      // 5. HUC12 Watersheds
      if (data.huc12 && data.huc12.length > 0) {
        console.log('[GeoJSON] Processing HUC12 watersheds:', data.huc12.length);
        const features = [];
        data.huc12.forEach(huc => {
          if (huc.geometry) {
            try {
              const normalizedGeometry = normalizeGeometryCoordinates(huc.geometry);
              if (normalizedGeometry) {
                features.push({
                  type: 'Feature',
                  geometry: normalizedGeometry,
                  properties: {
                    huc12: huc.huc12,
                    huc10: huc.huc10,
                    huc8: huc.huc8,
                    name: huc.name,
                    area_acres: huc.area_acres,
                    downstream_huc12: huc.downstream_huc12,
                    states: huc.states
                  }
                });
              }
            } catch (e) {
              console.warn('[GeoJSON] Error normalizing HUC12 geometry:', huc.huc12, e.message);
            }
          }
        });

        if (features.length > 0) {
          const geojson = createFeatureCollection(features);
          fs.writeFileSync(
            path.join(exportDir, '05_huc12_watersheds.geojson'),
            JSON.stringify(geojson, null, 2)
          );
          console.log('[GeoJSON] Created 05_huc12_watersheds.geojson');
        }
      }

      // 6. Flood Zones
      if (data.floodZones && data.floodZones.length > 0) {
        console.log('[GeoJSON] Processing flood zones:', data.floodZones.length);
        const features = [];
        data.floodZones.forEach(zone => {
          if (zone.geometry) {
            try {
              const normalizedGeometry = normalizeGeometryCoordinates(zone.geometry);
              if (normalizedGeometry) {
                features.push({
                  type: 'Feature',
                  geometry: normalizedGeometry,
                  properties: {
                    objectid: zone.objectid,
                    flood_zone: zone.flood_zone,
                    base_flood_elevation: zone.base_flood_elevation,
                    zone_subtype: zone.zone_subtype,
                    sfha: zone.sfha,
                    coastal_barrier: zone.coastal_barrier,
                    firm_date: zone.firm_date
                  }
                });
              }
            } catch (e) {
              console.warn('[GeoJSON] Error normalizing flood zone geometry:', zone.objectid, e.message);
            }
          }
        });

        if (features.length > 0) {
          const geojson = createFeatureCollection(features);
          fs.writeFileSync(
            path.join(exportDir, '06_flood_zones.geojson'),
            JSON.stringify(geojson, null, 2)
          );
          console.log('[GeoJSON] Created 06_flood_zones.geojson');
        }
      }

      // Create ZIP file
      return new Promise((resolve, reject) => {
        const output = new PassThrough();
        const archive = archiver('zip', { zlib: { level: 9 } });
        const chunks = [];

        output.on('data', chunk => chunks.push(chunk));
        output.on('end', () => {
          const buffer = Buffer.concat(chunks);
          
          // Clean up temporary files
          fs.rmSync(exportDir, { recursive: true, force: true });
          
          console.log('[GeoJSON] ZIP file created, size:', buffer.length, 'bytes');
          resolve(buffer);
        });

        archive.on('error', (err) => {
          fs.rmSync(exportDir, { recursive: true, force: true });
          reject(err);
        });

        archive.pipe(output);
        
        // Add all files from export directory
        archive.directory(exportDir + '/', false);
        
        archive.finalize();
      });
    } catch (error) {
      console.error('[GeoJSON] Error creating GeoJSON export:', error);
      throw error;
    }
  }

  // ============================================================================
  // LEGACY GEOPACKAGE FUNCTION (KEPT FOR REFERENCE)
  // ============================================================================

  function generateGeoPackage(data, bbox) {
    const Database = require('better-sqlite3');
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const tmpDir = os.tmpdir();
    const dbPath = path.join(tmpDir, `export_${Date.now()}.gpkg`);

    console.log('[GeoPackage] Creating spatially-enabled SQLite database at:', dbPath);
    console.log('[GeoPackage] Data summary:', {
      waterQualityStations: data.waterQualityStations?.length || 0,
      waterQualityResults: data.waterQualityResults?.length || 0,
      ebirdLocations: data.ebirdLocations?.length || 0,
      ebirdObservations: data.ebirdObservations?.length || 0,
      climateStations: data.climateStations?.length || 0,
      climateNormals: data.climateNormals?.length || 0,
      inaturalist: data.inaturalist?.length || 0,
      huc12: data.huc12?.length || 0,
      floodZones: data.floodZones?.length || 0
    });

    try {
      const db = new Database(dbPath);

      // Enable GeoPackage format
      db.pragma('application_id = 1196444487');
      db.pragma('user_version = 10300');

      // Create required GeoPackage tables
      db.exec(`
        CREATE TABLE gpkg_spatial_ref_sys (
          srs_id INTEGER PRIMARY KEY,
          organization_coordsys_id INTEGER NOT NULL,
          organization TEXT,
          definition TEXT NOT NULL,
          description TEXT
        );

        CREATE TABLE gpkg_contents (
          table_name TEXT PRIMARY KEY,
          data_type TEXT NOT NULL,
          identifier TEXT UNIQUE,
          description TEXT,
          last_change TEXT,
          min_x REAL,
          min_y REAL,
          max_x REAL,
          max_y REAL,
          srs_id INTEGER
        );

        CREATE TABLE gpkg_geometry_columns (
          table_name TEXT NOT NULL,
          column_name TEXT NOT NULL,
          geometry_type_name TEXT NOT NULL,
          srs_id INTEGER NOT NULL,
          z INTEGER NOT NULL DEFAULT 0,
          m INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (table_name, column_name)
        );
      `);

      // Insert WGS 84 spatial reference - use standard EPSG definition
      db.prepare(`
        INSERT OR IGNORE INTO gpkg_spatial_ref_sys 
        (srs_id, organization_coordsys_id, organization, definition, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(4326, 4326, 'EPSG', 
        'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433,9001]],TOWGS84[0,0,0,0,0,0,0]]',
        'WGS 84 - World Geodetic System 1984');
      
      console.log('[GeoPackage] Inserted spatial reference system EPSG:4326');

      // Create water quality stations table
      if (data.waterQualityStations && data.waterQualityStations.length > 0) {
        console.log('[GeoPackage] Creating water_quality_stations table...');
        db.exec(`
          CREATE TABLE water_quality_stations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            station_id TEXT NOT NULL UNIQUE,
            monitoring_location_identifier TEXT NOT NULL,
            monitoring_location_name TEXT,
            organization_name TEXT,
            monitoring_location_type TEXT,
            huc_code TEXT,
            drainage_area_square_miles REAL,
            geom BLOB,
            latitude REAL,
            longitude REAL
          )
        `);

        const stmtWQ = db.prepare(`
          INSERT INTO water_quality_stations 
          (station_id, monitoring_location_identifier, monitoring_location_name, organization_name,
           monitoring_location_type, huc_code, drainage_area_square_miles, geom, latitude, longitude)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertMany = db.transaction((records) => {
          for (const station of records) {
            try {
              // Convert to WKB binary format for GeoPackage
              const point = new wkx.Point(station.longitude, station.latitude);
              const wkbResult = point.toWkb();
              
              // Convert WKB Uint8Array to Buffer
              let wkbBuffer = null;
              if (Buffer.isBuffer(wkbResult)) {
                wkbBuffer = wkbResult;
              } else if (wkbResult instanceof Uint8Array) {
                // wkx returns Uint8Array, convert to Buffer
                wkbBuffer = Buffer.from(wkbResult);
              } else if (typeof wkbResult === 'string') {
                // If hex string, decode it
                wkbBuffer = Buffer.from(wkbResult, 'hex');
              } else {
                // Last resort conversion
                wkbBuffer = Buffer.from(wkbResult);
              }
              
              // Wrap with GeoPackage envelope
              const gpkgBuffer = wrapWkbForGeoPackage(wkbBuffer, 4326);
              
              stmtWQ.run(
                station.station_id,
                station.monitoring_location_identifier,
                station.monitoring_location_name,
                station.organization_name,
                station.monitoring_location_type,
                station.huc_code,
                station.drainage_area_square_miles,
                gpkgBuffer,  // GeoPackage-wrapped WKB Buffer
                station.latitude,
                station.longitude
              );
            } catch (e) {
              console.error(`[GeoPackage] Error converting station geometry for ${station.station_id}:`, e.message);
            }
          }
        });

        insertMany(data.waterQualityStations);

        // Verify geometry was written
        const geomCheck = db.prepare('SELECT COUNT(*) as count FROM water_quality_stations WHERE geom IS NOT NULL').get();
        console.log(`[GeoPackage] Water quality stations with geometry: ${geomCheck.count} of ${data.waterQualityStations.length}`);

        db.prepare(`
          INSERT INTO gpkg_geometry_columns 
          (table_name, column_name, geometry_type_name, srs_id, z, m)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('water_quality_stations', 'geom', 'POINT', 4326, 0, 0);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?)
        `).run('water_quality_stations', 'features', 'water_quality_stations', 
          'EPA Water Quality Monitoring Stations', -180, -90, 180, 90, 4326);
      }

      // Note: Projects are now display-only from ArcGIS REST service and not exported

      // Create water quality results table
      if (data.waterQualityResults && data.waterQualityResults.length > 0) {
        console.log('[GeoPackage] Creating water_quality_results table...');
        db.exec(`
          CREATE TABLE water_quality_results (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            monitoring_location_id TEXT,
            activity_id TEXT,
            date TEXT,
            parameter TEXT,
            result_value TEXT,
            units TEXT,
            status TEXT,
            media TEXT
          )
        `);

        const stmtRes = db.prepare(`
          INSERT INTO water_quality_results 
          (monitoring_location_id, activity_id, date, parameter, result_value, units, status, media)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertResults = db.transaction((records) => {
          for (const result of records) {
            stmtRes.run(
              result.monitoring_location_id, result.activity_id, result.date,
              result.parameter, result.result_value, result.units, result.status, result.media
            );
          }
        });

        insertResults(data.waterQualityResults);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?)
        `).run('water_quality_results', 'attributes', 'water_quality_results', 
          'EPA Water Quality Measurement Results', 4326);
      }

      // Create eBird locations table
      if (data.ebirdLocations && data.ebirdLocations.length > 0) {
        console.log('[GeoPackage] Creating ebird_locations table...');
        db.exec(`
          CREATE TABLE ebird_locations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            location_id TEXT NOT NULL UNIQUE,
            location_name TEXT,
            observation_count INTEGER,
            unique_species_count INTEGER,
            first_observation_date TEXT,
            last_observation_date TEXT,
            geom BLOB,
            latitude REAL,
            longitude REAL
          )
        `);

        const stmtEbird = db.prepare(`
          INSERT INTO ebird_locations 
          (location_id, location_name, observation_count, unique_species_count,
           first_observation_date, last_observation_date, geom, latitude, longitude)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertEbird = db.transaction((records) => {
          for (const loc of records) {
            try {
              // Convert to WKB binary format for GeoPackage
              const point = new wkx.Point(loc.longitude, loc.latitude);
              const wkbResult = point.toWkb();
              
              // Convert WKB Uint8Array to Buffer
              let wkbBuffer = null;
              if (Buffer.isBuffer(wkbResult)) {
                wkbBuffer = wkbResult;
              } else if (wkbResult instanceof Uint8Array) {
                wkbBuffer = Buffer.from(wkbResult);
              } else if (typeof wkbResult === 'string') {
                wkbBuffer = Buffer.from(wkbResult, 'hex');
              } else {
                wkbBuffer = Buffer.from(wkbResult);
              }
              
              // Wrap with GeoPackage envelope
              const gpkgBuffer = wrapWkbForGeoPackage(wkbBuffer, 4326);
              
              stmtEbird.run(
                loc.location_id, loc.location_name, loc.observation_count,
                loc.unique_species_count, loc.first_observation_date,
                loc.last_observation_date, gpkgBuffer, loc.latitude, loc.longitude
              );
            } catch (e) {
              console.error(`[GeoPackage] Error converting eBird location geometry for ${loc.location_id}:`, e.message);
            }
          }
        });

        insertEbird(data.ebirdLocations);

        db.prepare(`
          INSERT INTO gpkg_geometry_columns 
          (table_name, column_name, geometry_type_name, srs_id, z, m)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('ebird_locations', 'geom', 'POINT', 4326, 0, 0);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?)
        `).run('ebird_locations', 'features', 'ebird_locations', 
          'eBird Observation Hotspots', -180, -90, 180, 90, 4326);
      }

      // Create eBird observations table
      if (data.ebirdObservations && data.ebirdObservations.length > 0) {
        console.log('[GeoPackage] Creating ebird_observations table...');
        db.exec(`
          CREATE TABLE ebird_observations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            observation_id TEXT,
            location_id TEXT,
            species_code TEXT,
            common_name TEXT,
            observation_date TEXT,
            observation_time TEXT,
            quantity INTEGER
          )
        `);

        const stmtObs = db.prepare(`
          INSERT INTO ebird_observations 
          (observation_id, location_id, species_code, common_name, observation_date, observation_time, quantity)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        const insertObs = db.transaction((records) => {
          for (const obs of records) {
            stmtObs.run(
              obs.observation_id, obs.location_id, obs.species_code,
              obs.common_name, obs.observation_date, obs.observation_time, obs.quantity
            );
          }
        });

        insertObs(data.ebirdObservations);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?)
        `).run('ebird_observations', 'attributes', 'ebird_observations', 
          'eBird Species Observations', 4326);
      }

      // Create climate stations table
      if (data.climateStations && data.climateStations.length > 0) {
        console.log('[GeoPackage] Creating climate_stations table...');
        db.exec(`
          CREATE TABLE climate_stations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            station_id TEXT NOT NULL UNIQUE,
            ghcnd_id TEXT,
            station_name TEXT,
            elevation_m REAL,
            geom BLOB,
            latitude REAL,
            longitude REAL
          )
        `);

        const stmtClimate = db.prepare(`
          INSERT INTO climate_stations 
          (station_id, ghcnd_id, station_name, elevation_m, geom, latitude, longitude)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        const insertClimate = db.transaction((records) => {
          for (const station of records) {
            try {
              // Convert to WKB binary format for GeoPackage
              const point = new wkx.Point(station.longitude, station.latitude);
              const wkbResult = point.toWkb();
              
              // Convert WKB Uint8Array to Buffer
              let wkbBuffer = null;
              if (Buffer.isBuffer(wkbResult)) {
                wkbBuffer = wkbResult;
              } else if (wkbResult instanceof Uint8Array) {
                wkbBuffer = Buffer.from(wkbResult);
              } else if (typeof wkbResult === 'string') {
                wkbBuffer = Buffer.from(wkbResult, 'hex');
              } else {
                wkbBuffer = Buffer.from(wkbResult);
              }
              
              // Wrap with GeoPackage envelope
              const gpkgBuffer = wrapWkbForGeoPackage(wkbBuffer, 4326);
              
              stmtClimate.run(
                station.station_id, station.ghcnd_id, station.station_name,
                station.elevation_m, gpkgBuffer, station.latitude, station.longitude
              );
            } catch (e) {
              console.error(`[GeoPackage] Error converting climate station geometry for ${station.station_id}:`, e.message);
            }
          }
        });

        insertClimate(data.climateStations);

        db.prepare(`
          INSERT INTO gpkg_geometry_columns 
          (table_name, column_name, geometry_type_name, srs_id, z, m)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('climate_stations', 'geom', 'POINT', 4326, 0, 0);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?)
        `).run('climate_stations', 'features', 'climate_stations', 
          'Climate Monitoring Stations', -180, -90, 180, 90, 4326);
      }

      // Create climate normals table
      if (data.climateNormals && data.climateNormals.length > 0) {
        console.log('[GeoPackage] Creating climate_normals table...');
        db.exec(`
          CREATE TABLE climate_normals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            station_id TEXT,
            month INTEGER,
            avg_temp_f REAL,
            max_temp_f REAL,
            min_temp_f REAL,
            avg_precip_in REAL,
            avg_snowfall_in REAL
          )
        `);

        const stmtNorm = db.prepare(`
          INSERT INTO climate_normals 
          (station_id, month, avg_temp_f, max_temp_f, min_temp_f, avg_precip_in, avg_snowfall_in)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        const insertNorms = db.transaction((records) => {
          for (const norm of records) {
            stmtNorm.run(
              norm.station_id, norm.month, norm.avg_temp_f,
              norm.max_temp_f, norm.min_temp_f, norm.avg_precip_in, norm.avg_snowfall_in
            );
          }
        });

        insertNorms(data.climateNormals);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?)
        `).run('climate_normals', 'attributes', 'climate_normals', 
          'Climate Normal Data', 4326);
      }

      // Create iNaturalist table
      if (data.inaturalist && data.inaturalist.length > 0) {
        console.log('[GeoPackage] Creating inaturalist table...');
        db.exec(`
          CREATE TABLE inaturalist (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            obs_id TEXT,
            common_name TEXT,
            scientific_name TEXT,
            observation_date TEXT,
            quality_grade TEXT,
            user_login TEXT,
            geom BLOB,
            latitude REAL,
            longitude REAL
          )
        `);

        const stmtINat = db.prepare(`
          INSERT INTO inaturalist 
          (obs_id, common_name, scientific_name, observation_date, quality_grade, user_login, geom, latitude, longitude)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertINat = db.transaction((records) => {
          for (const obs of records) {
            try {
              // Convert to WKB binary format for GeoPackage
              const point = new wkx.Point(obs.longitude, obs.latitude);
              const wkbResult = point.toWkb();
              
              // Convert WKB Uint8Array to Buffer
              let wkbBuffer = null;
              if (Buffer.isBuffer(wkbResult)) {
                wkbBuffer = wkbResult;
              } else if (wkbResult instanceof Uint8Array) {
                wkbBuffer = Buffer.from(wkbResult);
              } else if (typeof wkbResult === 'string') {
                wkbBuffer = Buffer.from(wkbResult, 'hex');
              } else {
                wkbBuffer = Buffer.from(wkbResult);
              }
              
              // Wrap with GeoPackage envelope
              const gpkgBuffer = wrapWkbForGeoPackage(wkbBuffer, 4326);
              
              stmtINat.run(
                obs.id, obs.common_name, obs.scientific_name,
                obs.observation_date, obs.quality_grade, obs.user_login,
                gpkgBuffer, obs.latitude, obs.longitude
              );
            } catch (e) {
              console.error(`[GeoPackage] Error converting iNaturalist geometry for ${obs.id}:`, e.message);
            }
          }
        });

        insertINat(data.inaturalist);

        db.prepare(`
          INSERT INTO gpkg_geometry_columns 
          (table_name, column_name, geometry_type_name, srs_id, z, m)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('inaturalist', 'geom', 'POINT', 4326, 0, 0);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?)
        `).run('inaturalist', 'features', 'inaturalist', 
          'iNaturalist Species Observations', -180, -90, 180, 90, 4326);
      }

      // Create HUC12 table
      if (data.huc12 && data.huc12.length > 0) {
        console.log('[GeoPackage] Creating huc12 table...');
        db.exec(`
          CREATE TABLE huc12 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            huc12 TEXT,
            huc10 TEXT,
            huc8 TEXT,
            name TEXT,
            area_acres REAL,
            downstream_huc12 TEXT,
            states TEXT,
            geom BLOB
          )
        `);

        const stmtHUC = db.prepare(`
          INSERT INTO huc12 
          (huc12, huc10, huc8, name, area_acres, downstream_huc12, states, geom)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertHUC = db.transaction((records) => {
          for (const huc of records) {
            // Convert GeoJSON geometry to WKB binary format for GeoPackage
            let gpkgBuffer = null;
            if (huc.geometry) {
              try {
                const geom = wkx.Geometry.fromGeoJSON(huc.geometry);
                const wkbResult = geom.toWkb();
                
                // Convert WKB Uint8Array to Buffer
                let wkbBuffer = null;
                if (Buffer.isBuffer(wkbResult)) {
                  wkbBuffer = wkbResult;
                } else if (wkbResult instanceof Uint8Array) {
                  wkbBuffer = Buffer.from(wkbResult);
                } else if (typeof wkbResult === 'string') {
                  wkbBuffer = Buffer.from(wkbResult, 'hex');
                } else {
                  wkbBuffer = Buffer.from(wkbResult);
                }
                
                // Wrap with GeoPackage envelope
                gpkgBuffer = wrapWkbForGeoPackage(wkbBuffer, 4326);
                
                console.log(`[GeoPackage] Successfully converted HUC12 geometry for ${huc.huc12}`);
              } catch (e) {
                console.error(`[GeoPackage] Error converting HUC12 geometry for ${huc.huc12}:`, e.message);
              }
            } else {
              console.warn(`[GeoPackage] No geometry found for HUC12 ${huc.huc12}`);
            }
            
            stmtHUC.run(
              huc.huc12 || 'N/A', 
              huc.huc10 || 'N/A', 
              huc.huc8 || 'N/A', 
              huc.name || 'Unnamed', 
              huc.area_acres || null, 
              huc.downstream_huc12 || null, 
              huc.states || null, 
              gpkgBuffer
            );
          }
        });

        insertHUC(data.huc12);

        db.prepare(`
          INSERT INTO gpkg_geometry_columns 
          (table_name, column_name, geometry_type_name, srs_id, z, m)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('huc12', 'geom', 'POLYGON', 4326, 0, 0);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?)
        `).run('huc12', 'features', 'huc12', 
          'HUC-12 Watershed Boundaries', -180, -90, 180, 90, 4326);
      }

      // Create flood zones table
      if (data.floodZones && data.floodZones.length > 0) {
        console.log('[GeoPackage] Creating flood_zones table...');
        db.exec(`
          CREATE TABLE flood_zones (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            objectid INTEGER,
            flood_zone TEXT,
            base_flood_elevation REAL,
            zone_subtype TEXT,
            sfha TEXT,
            coastal_barrier TEXT,
            firm_date TEXT,
            geom BLOB
          )
        `);

        const stmtFlood = db.prepare(`
          INSERT INTO flood_zones 
          (objectid, flood_zone, base_flood_elevation, zone_subtype, sfha, coastal_barrier, firm_date, geom)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertFlood = db.transaction((records) => {
          for (const zone of records) {
            // Convert GeoJSON geometry to WKB binary format for GeoPackage
            let gpkgBuffer = null;
            if (zone.geometry) {
              try {
                const geom = wkx.Geometry.fromGeoJSON(zone.geometry);
                const wkbResult = geom.toWkb();
                
                // Convert WKB Uint8Array to Buffer
                let wkbBuffer = null;
                if (Buffer.isBuffer(wkbResult)) {
                  wkbBuffer = wkbResult;
                } else if (wkbResult instanceof Uint8Array) {
                  wkbBuffer = Buffer.from(wkbResult);
                } else if (typeof wkbResult === 'string') {
                  wkbBuffer = Buffer.from(wkbResult, 'hex');
                } else {
                  wkbBuffer = Buffer.from(wkbResult);
                }
                
                // Wrap with GeoPackage envelope
                gpkgBuffer = wrapWkbForGeoPackage(wkbBuffer, 4326);
                
                console.log(`[GeoPackage] Successfully converted flood zone geometry for ${zone.objectid}`);
              } catch (e) {
                console.error(`[GeoPackage] Error converting flood zone geometry for ${zone.objectid}:`, e.message);
              }
            } else {
              console.warn(`[GeoPackage] No geometry found for flood zone ${zone.objectid}`);
            }
            
            stmtFlood.run(
              zone.objectid, zone.flood_zone, zone.base_flood_elevation,
              zone.zone_subtype, zone.sfha, zone.coastal_barrier, zone.firm_date, gpkgBuffer
            );
          }
        });

        insertFlood(data.floodZones);

        db.prepare(`
          INSERT INTO gpkg_geometry_columns 
          (table_name, column_name, geometry_type_name, srs_id, z, m)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('flood_zones', 'geom', 'POLYGON', 4326, 0, 0);

        db.prepare(`
          INSERT INTO gpkg_contents 
          (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
          VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?)
        `).run('flood_zones', 'features', 'flood_zones', 
          'FEMA Flood Hazard Zones', -180, -90, 180, 90, 4326);
      }

      db.close();
      console.log('[GeoPackage] Database created successfully');

      const buffer = fs.readFileSync(dbPath);
      console.log('[GeoPackage] File read, size:', buffer.length);

      // Clean up temp file
      fs.unlinkSync(dbPath);

      return buffer;
    } catch (error) {
      console.error('[GeoPackage] Error creating database:', error);
      throw error;
    }
  }

  // ============================================================================
  // MAIN EXPORT ENDPOINT
  // ============================================================================

  router.post('/', async (req, res) => {
    try {
      const { area, datasets, format } = req.body;

      // Validate input
      if (!area || !datasets || !format) {
        return res.status(400).json({
          success: false,
          error: 'Missing required fields: area, datasets, format'
        });
      }

      if (!['geojson', 'excel', 'geopackage'].includes(format)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid format. Must be "geojson", "excel", or "geopackage"'
        });
      }

      // Parse and validate area
      let parsedArea;
      try {
        parsedArea = parseArea(area);
      } catch (e) {
        return res.status(400).json({
          success: false,
          error: 'Invalid area configuration',
          message: e.message
        });
      }

      let bbox = parsedArea.type === 'bbox' 
        ? parsedArea 
        : parsedArea.type === 'line_buffer'
          ? await lineBufferToBbox(parsedArea.coordinates, parsedArea.radius_km)
          : await radiusToBbox(parsedArea.project_id, parsedArea.radius_km);

      console.log('[Export] Using', parsedArea.type, 'mode with bbox:', bbox);

      // Validate bounds
      if (bbox.north <= bbox.south || bbox.east <= bbox.west) {
        return res.status(400).json({
          success: false,
          error: 'Invalid bounding box'
        });
      }

      // Collect requested data
      const data = {};

      // Note: Projects are display-only and fetched from ArcGIS REST service
      // They are no longer exported to maintain separation of concerns

      if (datasets.includes('ebird')) {
        const locations = await queryEbirdLocations(bbox);
        data.ebirdLocations = locations;
        if (locations.length > 0) {
          const locationIds = locations.map(l => l.location_id);
          data.ebirdObservations = await queryEbirdObservations(locationIds);
        }
      }

      if (datasets.includes('water-quality')) {
        const stations = await queryWaterQualityStations(bbox);
        data.waterQualityStations = stations;
        console.log(`[Export] Assigned ${stations.length} water quality stations to export data`);
        if (stations.length > 0) {
          const monitoringLocationIds = stations.map(s => s.monitoring_location_identifier);
          console.log(`[Export] Extracted monitoring location IDs: ${monitoringLocationIds.length} IDs`);
          data.waterQualityResults = await queryWaterQualityResults(monitoringLocationIds);
          console.log(`[Export] Assigned ${data.waterQualityResults.length} water quality results to export data`);
        }
      }

      if (datasets.includes('climate')) {
        const stations = await queryClimateStations(bbox);
        data.climateStations = stations;
        if (stations.length > 0) {
          const stationIds = stations.map(s => s.station_id);
          data.climateNormals = await queryClimateNormals(stationIds);
        }
      }

      if (datasets.includes('inaturalist')) {
        data.inaturalist = await queryINaturalist(bbox);
      }

      if (datasets.includes('huc12')) {
        data.huc12 = await queryHUC12(bbox);
      }

      if (datasets.includes('flood-zones')) {
        data.floodZones = await queryFloodZones(bbox);
      }

      // Generate file
      let fileBuffer, contentType, filename;

      if (format === 'excel') {
        fileBuffer = await generateExcel(data, bbox);
        contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        filename = `export_${new Date().toISOString().split('T')[0]}.xlsx`;
      } else if (format === 'geojson') {
        console.log('[Export] Generating GeoJSON ZIP file with individual layers...');
        console.log('[Export] Data to export:', {
          waterQualityStations: data.waterQualityStations?.length || 0,
          ebirdLocations: data.ebirdLocations?.length || 0,
          climateStations: data.climateStations?.length || 0,
          inaturalist: data.inaturalist?.length || 0,
          huc12: data.huc12?.length || 0,
          floodZones: data.floodZones?.length || 0
        });
        fileBuffer = await generateGeoJSON(data, bbox);
        contentType = 'application/zip';
        filename = `export_${new Date().toISOString().split('T')[0]}.zip`;
      } else if (format === 'geopackage') {
        console.log('[Export] Generating GeoPackage file...');
        console.log('[Export] Data to export:', {
          waterQualityStations: data.waterQualityStations?.length || 0,
          waterQualityResults: data.waterQualityResults?.length || 0,
          ebirdLocations: data.ebirdLocations?.length || 0,
          ebirdObservations: data.ebirdObservations?.length || 0,
          climateStations: data.climateStations?.length || 0,
          climateNormals: data.climateNormals?.length || 0,
          inaturalist: data.inaturalist?.length || 0,
          huc12: data.huc12?.length || 0,
          floodZones: data.floodZones?.length || 0
        });
        fileBuffer = generateGeoPackage(data, bbox);
        contentType = 'application/geopackage+sqlite3';
        filename = `export_${new Date().toISOString().split('T')[0]}.gpkg`;
      } else {
        return res.status(400).json({
          success: false,
          error: 'Invalid format'
        });
      }

      // Send file
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', fileBuffer.length);
      res.send(fileBuffer);

    } catch (error) {
      console.error('Export error:', error);
      res.status(500).json({
        success: false,
        error: 'Export failed',
        message: error.message
      });
    }
  });

  return router;
};
