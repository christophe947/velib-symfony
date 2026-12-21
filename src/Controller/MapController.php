<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;
use App\Service\VelibApiService;

final class MapController extends AbstractController
{
    #[Route('/carte', name: 'app_map')]
    #[Route('/maplibre', name: 'app_maplibre')]
    public function index(Request $request): Response
    {
        // Comme URLSearchParams.getAll('station'), conserver les doublons avant normalisation PHP.
        $stations = [];
        foreach (explode('&', $request->server->get('QUERY_STRING', '')) as $parameter) {
            $parts = explode('=', $parameter, 2);
            if ('station' === urldecode($parts[0])) {
                $stations[] = urldecode($parts[1] ?? '');
            }
        }

        $parameters = 1 === count($stations) && ctype_digit($stations[0])
            ? ['station' => $stations[0]]
            : [];

        return $this->redirectToRoute(
            'app_home',
            $parameters,
            Response::HTTP_MOVED_PERMANENTLY,
        );
    }

    #[Route('/ancienne-carte', name: 'app_legacy_map')]
    public function legacyMap(
        Request $request,
        VelibApiService $velibApiService,
    ): Response
    {
        $selectedStation = $request->query->get('station');
        $stations = $velibApiService->getStations();

        return $this->render('map/index.html.twig', [
            'stations' => $stations,
            'selectedStation' => $selectedStation
        ]);
    }
}
