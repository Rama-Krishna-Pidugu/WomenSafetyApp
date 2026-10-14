// OSM tile servers reject requests with no Referer (HTTP 403 "Access blocked").
// WebViews loading inline HTML send none, so give them a real https origin.
export const OSM_REFERER_BASE_URL = "https://aegis-women-safety.app";
