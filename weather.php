<?php

$curl = curl_init();

curl_setopt_array($curl, [
	CURLOPT_URL => "https://weather-by-api-ninjas.p.rapidapi.com/v1/weather?city=.$city",
	CURLOPT_RETURNTRANSFER => true,
	CURLOPT_ENCODING => "",
	CURLOPT_MAXREDIRS => 10,
	CURLOPT_TIMEOUT => 30,
	CURLOPT_HTTP_VERSION => CURL_HTTP_VERSION_1_1,
	CURLOPT_CUSTOMREQUEST => "GET",
	CURLOPT_HTTPHEADER => [
		"X-RapidAPI-Host: weather-by-api-ninjas.p.rapidapi.com",
		"X-RapidAPI-Key: 0909ee35f6msh3d10ed15c5d8c19p139502jsne2d778bf3df4"
	],
]);

$response = curl_exec($curl);
$err = curl_error($curl);

curl_close($curl);

if ($err) {
	echo "cURL Error #:" . $err;
} else {
	echo $response;
}