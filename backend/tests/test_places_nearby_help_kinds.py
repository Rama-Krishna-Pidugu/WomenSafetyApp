from app.services import places_service as ps


def test_query_has_one_capped_block_per_kind():
    ql = ps._overpass_ql(["police", "transport"], 17.38, 78.48, 4000, per_kind=25)
    assert ql.count("out center 25;") == 2
    assert '["highway"="bus_stop"]' in ql and '["amenity"="police"]' in ql


def test_nearby_help_kinds_are_parsed_with_hours_and_website():
    elements = [
        {"type": "node", "id": 1, "lat": 17.385, "lon": 78.487,
         "tags": {"social_facility:for": "woman", "name": "Sakhi Centre", "opening_hours": "24/7", "website": "https://x.test"}},
        {"type": "node", "id": 2, "lat": 17.386, "lon": 78.487, "tags": {"highway": "bus_stop", "name": "Stop"}},
        {"type": "node", "id": 3, "lat": 17.386, "lon": 78.488, "tags": {"emergency": "ambulance_station"}},
    ]
    places = ps._parse_overpass(elements, ["women_support", "transport", "ambulance"], 17.385, 78.487, 4000)
    kinds = {p["kind"] for p in places}
    assert kinds == {"women_support", "transport", "ambulance"}
    women = next(p for p in places if p["kind"] == "women_support")
    assert women["opening_hours"] == "24/7" and women["website"] == "https://x.test"
    assert women["open_24h"] is True


def test_normalise_accepts_new_kinds():
    assert ps._normalise_kinds(["ngo", "ambulance", "bogus"]) == ["ngo", "ambulance"]
